import { readFile } from 'node:fs/promises';
import { pictureRetiming } from '@opencut/shared';
import {
  interpolationSampleBytes,
  MediaError,
  readMp4FrameIndex,
  videoSourceDuration,
  type VisualTimelineClip,
  type MediaMetadata,
  type Mp4FrameIndex,
} from '@opencut/media';
import { nativeKernels } from '@opencut/media/native-kernels';
import type { CompiledVideo } from './video-compiler.js';
import type { VideoRecipeInspection } from './video-recipe.js';
import { frameTime, type FrameRate, type RationalTime } from './time.js';
import { fingerprintFile, missing } from './video-integrity.js';
import { videoInputIdentity } from './video-input.js';

export function pictureSampleWindow(
  layer: VisualTimelineClip,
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
  media: MediaMetadata | undefined,
) {
  const durationSeconds = media ? videoSourceDuration(media) : null;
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
  const indices = new Map<string, Promise<Mp4FrameIndex>>();
  return (path: string) => {
    let index = indices.get(path);
    if (!index) {
      index = readMp4FrameIndex(path, signal);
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
  const sortedUnique = (frames: readonly number[]) =>
    [...new Set(frames)].sort((a, b) => a - b);
  const positions = requested && sortedUnique(requested);
  const provenance = new Map<string, Promise<Buffer | undefined>>();
  async function sampleReport(
    entry: NonNullable<VideoRecipeInspection['interpolationSamples']>,
  ) {
    try {
      if (entry.bytes > 32 * 1024 * 1024) return;
      const hash = await fingerprintFile(entry.path, signal);
      if (hash.bytes !== entry.bytes || hash.sha256 !== entry.sha256) return;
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
    layer: VisualTimelineClip & { path: string },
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
      positions ?? sortedUnique([first, first + 1, last - 2, last - 1]);
    const frames = candidates
      .filter((frame) => frame >= first && frame < last)
      .map((outputFrame) => ({
        outputFrame,
        compositionFrame: compositionFrame(outputFrame),
      }));
    if (requested && !frames.length) return;
    if (pending) return { status: 'pending-recipe' as const, frames };
    const { ticks, timeBase, firstPts } = await frameIndex(path);
    if (video.sourceIdentity(path) !== videoInputIdentity(path))
      throw new MediaError(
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
        const offset = index * interpolationSampleBytes;
        const recorded =
          sourceSamples &&
          offset + interpolationSampleBytes <= sourceSamples.length
            ? sourceSamples
            : undefined;
        const kind = recorded
          ? Number(recorded.readBigInt64LE(offset))
          : undefined;
        return {
          ...position,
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
