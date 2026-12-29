import { readFile } from 'node:fs/promises';
import { evaluateVisual, pictureRetiming } from '@opencut/shared';
import * as Media from '@opencut/media';
import { nativeKernels } from '@opencut/media/native-kernels';
import type { CompiledVideo } from './video-compiler.js';
import type { VideoRecipeInspection } from './video-recipe.js';
import { frameTime, type FrameRate, type RationalTime } from './time.js';
import { samplePositions } from './sample-positions.js';
import {
  fingerprintFile,
  matchesFingerprint,
  missing,
} from './video-integrity.js';
import { videoInputIdentity } from './video-input.js';

export function pictureSampleWindow(
  layer: Media.VisualTimelineClip,
  rate: FrameRate,
) {
  const { timelineStartFrame: start, frameCount, retiming } = layer;
  return {
    clock: { ...rate, start, end: start + frameCount },
    timelineStart: start,
    layerStart: start,
    layerFrames: frameCount,
    sourceStart: layer.sourceStartFrame,
    still: false,
    canSeek: false,
    ...(retiming && { retiming: pictureRetiming(retiming) }),
  };
}

export function sourceWindowReport(
  start: RationalTime,
  end: RationalTime,
  media: Media.MediaMetadata | undefined,
) {
  const durationSeconds = media ? Media.videoSourceDuration(media) : null;
  return {
    start,
    end,
    handles: {
      beforeSeconds: start.numerator / start.denominator,
      afterSeconds:
        durationSeconds === null
          ? null
          : Math.max(0, durationSeconds - end.numerator / end.denominator),
    },
  };
}

export function cachePictureFrameIndices(signal?: AbortSignal) {
  const indices = new Map<string, Promise<Media.Mp4FrameIndex>>();
  return (path: string) => {
    let index = indices.get(path);
    if (!index) {
      index = Media.readMp4FrameIndex(path, signal);
      indices.set(path, index);
    }
    return index;
  };
}

export function planCutSamples(
  video: CompiledVideo,
  rate: FrameRate,
  outputRate: FrameRate,
  signal: AbortSignal,
  frameIndex: ReturnType<typeof cachePictureFrameIndices>,
  requested?: readonly number[],
) {
  const positions = requested && samplePositions(requested);
  const provenance = new Map<string, Promise<Buffer | undefined>>();
  async function sampleReport(
    entry: NonNullable<VideoRecipeInspection['interpolationSamples']>,
  ) {
    try {
      if (entry.bytes > 32 * 1024 * 1024) return;
      const hash = await fingerprintFile(entry.path, signal);
      if (!matchesFingerprint(hash, entry)) return;
      const bytes = await readFile(entry.path, { signal });
      if (
        bytes.length === entry.bytes &&
        videoInputIdentity(entry.path) === hash.identity
      )
        return bytes;
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  return async function sample(
    layer: Media.VisualTimelineClip & { path: string },
    {
      pending,
      recipe,
      interpolationStep,
    }: {
      pending: boolean;
      recipe: VideoRecipeInspection | undefined;
      interpolationStep: number | undefined;
    },
  ) {
    const { path } = layer;
    const window = pictureSampleWindow(layer, rate);
    const { start, end } = window.clock;
    const kernels = nativeKernels();
    const first = kernels.framePosition(
      frameTime(start, rate),
      outputRate,
    ).ceil;
    const last = kernels.framePosition(frameTime(end, rate), outputRate).ceil;
    const compositionFrame = (frame: number) =>
      kernels.framePosition(frameTime(frame, outputRate), rate).floor;
    const candidates =
      positions ?? samplePositions([first, first + 1, last - 2, last - 1]);
    const frames = candidates(first, last).map((outputFrame) => ({
      outputFrame,
      compositionFrame: compositionFrame(outputFrame),
    }));
    if (requested && !frames.length) return;
    if (pending) return { status: 'pending-recipe' as const, frames };
    const { ticks, timeBase, firstPts } = await frameIndex(path);
    if (video.sourceIdentity(path) !== videoInputIdentity(path))
      throw new Media.MediaError(
        `Picture source changed during cut sampling: '${path}'.`,
      );
    const entry = recipe?.interpolationSamples;
    let sourceSamples: Buffer | undefined;
    if (
      entry &&
      entry.step === interpolationStep &&
      recipe?.steps.length === entry.step + 1
    ) {
      let report = provenance.get(entry.path);
      if (!report) {
        report = sampleReport(entry);
        provenance.set(entry.path, report);
      }
      sourceSamples = await report;
    }
    const selected = kernels.pictureSampleFrames(
      ticks,
      timeBase,
      window,
      frames.map(({ outputFrame, compositionFrame: frame }) => ({
        frame,
        ...(outputFrame > first && {
          previousFrame: compositionFrame(outputFrame - 1),
        }),
      })),
    );
    function heldTranslation(frame: number, previous: number) {
      if (!layer.animation || frame === previous) return;
      const { keyframes, start } = layer.animation;
      const at = (n: number) =>
        evaluateVisual(layer, keyframes, frameTime(n, rate), start);
      const before = at(previous);
      const after = at(frame);
      const x = (after.x ?? 0) - (before.x ?? 0);
      const y = (after.y ?? 0) - (before.y ?? 0);
      if (x || y) return { x, y };
    }
    const status =
      interpolationStep !== undefined && !sourceSamples
        ? 'interpolation-provenance-unavailable'
        : 'resolved';
    return {
      status,
      sourceTimeBase: timeBase,
      firstSourcePts: firstPts,
      frames: selected.map(({ index, tick, held }, i) => {
        const position = frames[i]!;
        const offset = index * Media.interpolationSampleBytes;
        const recorded =
          sourceSamples &&
          offset + Media.interpolationSampleBytes <= sourceSamples.length
            ? sourceSamples
            : undefined;
        const kind = recorded
          ? Number(recorded.readBigInt64LE(offset))
          : undefined;
        return {
          ...position,
          ...(held && {
            heldTranslation: heldTranslation(
              position.compositionFrame,
              compositionFrame(position.outputFrame - 1),
            ),
          }),
          sourceFrame: index,
          sourcePts: tick + firstPts,
          kind:
            held || kind === 2
              ? 'hold'
              : kind === 1
                ? 'interpolated'
                : kind === 0 || interpolationStep === undefined
                  ? 'original'
                  : 'unknown',
          ...(recorded && {
            interpolationInputMicroseconds: [
              Number(recorded.readBigInt64LE(offset + 8)),
              Number(recorded.readBigInt64LE(offset + 16)),
            ],
          }),
        };
      }),
    };
  };
}
