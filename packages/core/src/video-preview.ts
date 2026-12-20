import {
  renderContactSheet,
  renderTimelineFrame,
  renderVideoTimeline,
} from '@opencut/media';
import type { RenderControls, VideoTimelineOptions } from '@opencut/media';
import {
  inspectCompiledTimeline,
  inspectProject,
  previewFrameIndex,
  previewClipSchema,
  previewFrameSchema,
  previewSheetSchema,
} from './inspection.js';
import { frameTime, type RationalTime } from './time.js';
import type { CompiledVideo } from './video-compiler.js';
import { openAudioMixCache } from './video-audio-mix.js';
import { describeMusicComparison } from './music-comparison.js';
import { inspectTimelineFraming } from './timeline-framing.js';
import { withRenderSources } from './render-sources.js';
import { openPictureCache } from './video-picture-cache.js';

export type PreviewPosition = number | RationalTime;
export type VideoPreviewOptions = Pick<
  RenderControls,
  'signal' | 'maxDimension' | 'quality'
>;
export type VideoPreviewRange = { startFrame?: number; endFrame?: number };
export class VideoPreviewRangeError extends RangeError {}

export function evenlySpacedFrames(start: number, end: number, count: number) {
  if (count === 1) return [start];
  return Array.from(
    { length: count },
    (_, i) => start + Math.floor(((end - start - 1) * i) / (count - 1)),
  );
}

export function previewVideo(video: CompiledVideo) {
  return createVideoPreview(video, false);
}

export function previewPinnedVideo(
  video: CompiledVideo,
  pinnedPlan: Awaited<ReturnType<CompiledVideo['resolveRender']>>,
  scratchDirectory: string,
) {
  const { frame, clip } = createVideoPreview(
    video,
    false,
    pinnedPlan,
    scratchDirectory,
  );
  return {
    frame,
    clip,
    full(output: string, options?: Parameters<typeof clip>[2]) {
      return createVideoPreview(video, true, pinnedPlan, scratchDirectory).clip(
        { startFrame: 0, endFrame: video.frameCount },
        output,
        options,
      );
    },
  };
}

function createVideoPreview(
  video: CompiledVideo,
  fullPlayback: boolean,
  pinnedPlan?: Awaited<ReturnType<CompiledVideo['resolveRender']>>,
  scratchDirectory?: string,
) {
  const { project, path, frameCount } = video;
  const { frameRate } = project.settings;
  const base = {
    inspectionVersion: 1,
    projectPath: path,
    projectId: project.metadata.id,
    frameRate,
  };
  function range(startFrame: number, endFrame: number) {
    if (
      !Number.isSafeInteger(startFrame) ||
      !Number.isSafeInteger(endFrame) ||
      startFrame < 0 ||
      endFrame <= startFrame ||
      endFrame > frameCount
    )
      throw new VideoPreviewRangeError(
        `Select a range with 0 <= from < to <= ${frameCount} frames.`,
      );
    return { startFrame, endFrame };
  }
  return {
    frameCount,
    inspect: () => inspectProject(project, path),
    inspectFrame: (position: PreviewPosition) =>
      inspectCompiledTimeline(video, previewFrameIndex(position, frameRate)),
    inspectFraming: (
      report: ReturnType<typeof inspectCompiledTimeline>,
      signal?: AbortSignal,
    ) => inspectTimelineFraming(video, report, signal),
    createFramingInspector() {
      const fingerprints: NonNullable<
        Parameters<typeof inspectTimelineFraming>[3]
      > = new Map();
      return (
        report: ReturnType<typeof inspectCompiledTimeline>,
        signal?: AbortSignal,
      ) => inspectTimelineFraming(video, report, signal, fingerprints);
    },
    async frame(
      position: PreviewPosition,
      output: string,
      options: VideoPreviewOptions &
        Pick<RenderControls, 'audioComparison'> & {
          previewAtSize?: boolean;
        } = {},
    ) {
      const frame = previewFrameIndex(position, frameRate);
      const selection = range(frame, frame + 1);
      const quality = options.quality ?? 'fast';
      const revision = await video.forQuality(quality, true, options.signal);
      const { previewAtSize, audioComparison } = options;
      const result = await withRenderSources(
        revision,
        options.signal,
        (plan) =>
          renderTimelineFrame({
            ...plan,
            signal: options.signal,
            maxDimension: options.maxDimension,
            previewAtSize,
            audioComparison,
            quality,
            output,
            ...(scratchDirectory && { scratchDirectory }),
            range: selection,
          }),
        {
          audioComparison,
          ...(revision === video && pinnedPlan && { pinnedPlan }),
        },
      );
      return previewFrameSchema.parse({
        ...base,
        ...result,
        kind: 'frame',
        quality,
        frame,
        time: frameTime(frame, frameRate),
      });
    },
    async contactSheet(
      selection: VideoPreviewRange,
      output: string,
      options: VideoPreviewOptions & {
        count?: number;
        columns?: number;
        frames?: number[];
      } = {},
    ) {
      const { startFrame, endFrame } = range(
        selection.startFrame ?? 0,
        selection.endFrame ?? frameCount,
      );
      const {
        count = options.frames?.length ?? Math.min(8, endFrame - startFrame),
        columns = Math.min(4, count),
        signal,
        maxDimension,
        quality = 'fast',
      } = options;
      if (
        !Number.isSafeInteger(count) ||
        count < 1 ||
        count > Math.min(16, endFrame - startFrame) ||
        !Number.isSafeInteger(columns) ||
        columns < 1 ||
        columns > count ||
        options.frames?.some(
          (frame) =>
            !Number.isSafeInteger(frame) ||
            frame < startFrame ||
            frame >= endFrame,
        )
      )
        throw new VideoPreviewRangeError(
          'Contact sheets require 1–16 samples within the range and 1–sample-count columns.',
        );
      const frames =
        options.frames ?? evenlySpacedFrames(startFrame, endFrame, count);
      const revision = await video.forQuality(quality, true, signal);
      const result = await withRenderSources(revision, signal, (plan) =>
        renderContactSheet(
          { ...plan, signal, maxDimension, quality, output },
          frames,
          columns,
        ),
      );
      return previewSheetSchema.parse({
        ...base,
        ...result,
        kind: 'contact-sheet',
        quality,
        startFrame,
        endFrame,
        samples: frames.map((frame, i) => ({
          frame,
          time: frameTime(frame, frameRate),
          x: (i % columns) * result.cellWidth,
          y: Math.floor(i / columns) * (result.tileHeight + result.labelHeight),
        })),
      });
    },
    async clip(
      selection: Required<VideoPreviewRange>,
      output: string,
      options: VideoPreviewOptions &
        Pick<
          RenderControls,
          | 'onProgress'
          | 'audioComparison'
          | 'audioBitrateKbps'
          | 'audioChannels'
          | 'audioSampleRate'
        > &
        Pick<VideoTimelineOptions, 'previewPcm' | 'previewPictures'> & {
          audioMixCacheDirectory?: string | undefined;
          pictureCacheDirectory?: string | undefined;
          quick?: boolean | undefined;
          burnSubtitles?: boolean | undefined;
          maxFrameRate?: RenderControls['outputFrameRate'];
        } = {},
    ) {
      const { startFrame, endFrame } = range(
        selection.startFrame,
        selection.endFrame,
      );
      if (
        !fullPlayback &&
        BigInt(endFrame - startFrame) * BigInt(frameRate.denominator) >
          30n * BigInt(frameRate.numerator)
      )
        throw new VideoPreviewRangeError(
          'Preview clips are limited to 30 seconds; select a shorter range.',
        );
      const { signal, onProgress } = options;
      const quality = options.quality ?? 'fast';
      const audioControls = {
        audioComparison: options.audioComparison,
        audioBitrateKbps: options.audioBitrateKbps,
        audioChannels: options.audioChannels,
        audioSampleRate: options.audioSampleRate,
      };
      const revision = await video.forQuality(quality, true, signal);
      const { pictureCacheDirectory, quick } = options;
      if (quick && pictureCacheDirectory !== undefined)
        throw new VideoPreviewRangeError(
          'Choose a quick preview or a delivery picture cache.',
        );
      const audioMixCache = await openAudioMixCache(
        options.audioMixCacheDirectory,
        signal,
      );
      const {
        path,
        width,
        height,
        frameRate: playbackFrameRate,
        frameCount,
        durationSeconds,
        audioMix,
        audioChannelRouting,
        warnings,
        musicLoudness,
        pictureRanges,
      } = await withRenderSources(
        revision,
        signal,
        async (plan) =>
          renderVideoTimeline({
            ...plan,
            ...(options.burnSubtitles === false && {
              visualClips: plan.visualClips.filter(({ subtitle }) => !subtitle),
            }),
            signal,
            ...(onProgress && { onProgress }),
            maxDimension: options.maxDimension ?? 640,
            previewFrameRateLimit: options.maxFrameRate,
            ...(quick && { previewAtSize: true }),
            ...(pinnedPlan && {
              indexedPictureSeek: true,
              previewPictures: options.previewPictures,
              previewPcm: options.previewPcm,
            }),
            ...(pictureCacheDirectory !== undefined && {
              pictureCache: await openPictureCache(
                pictureCacheDirectory,
                revision,
                signal,
              ),
              reusePreviewPicture: true,
            }),
            ...audioControls,
            ...(audioMixCache && { audioMixCache }),
            quality,
            output,
            ...(scratchDirectory && { scratchDirectory }),
            range: { startFrame, endFrame },
          }),
        {
          ...audioControls,
          pictureCacheDirectory,
          ...(revision === video && pinnedPlan && { pinnedPlan }),
        },
      );
      const result = previewClipSchema.parse({
        ...base,
        path,
        width,
        height,
        frameRate: playbackFrameRate,
        frameCount,
        durationSeconds,
        quality,
        kind: 'clip',
        startFrame,
        endFrame,
        startTime: frameTime(startFrame, frameRate),
        endTime: frameTime(endFrame, frameRate),
      });
      const musicComparison = describeMusicComparison(revision.project);
      return {
        ...result,
        ...(quick && { composition: 'preview-size' as const }),
        ...(pictureRanges && { pictureRanges }),
        ...(audioMix && { audioMix }),
        ...(audioChannelRouting && { audioChannelRouting }),
        ...(warnings && { warnings }),
        ...(musicLoudness && { musicLoudness }),
        ...(musicComparison && { musicComparison }),
      };
    },
  };
}
