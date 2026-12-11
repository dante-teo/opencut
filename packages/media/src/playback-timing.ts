import type { VideoTimelineOptions } from './render.js';

type FrameGrid = {
  startFrame: number;
  endFrame: number;
  outputFrameCount: number;
  outputFrameRate: VideoTimelineOptions['frameRate'];
};

/** Decode every frame when the requested cadence needs a fractional stride. */
export function playbackTiming(
  { startFrame, endFrame, outputFrameCount, outputFrameRate: rate }: FrameGrid,
  limit: VideoTimelineOptions['previewFrameRateLimit'],
) {
  const rangeFrameCount = endFrame - startFrame;
  const resamplePlayback =
    limit !== undefined && outputFrameCount < rangeFrameCount;
  const playbackStride =
    resamplePlayback && rangeFrameCount % outputFrameCount === 0
      ? rangeFrameCount / outputFrameCount
      : 1;
  const resample =
    `fps=${rate.numerator}/${rate.denominator}:round=up:eof_action=pass,` +
    `tpad=stop_mode=clone:stop=1,trim=end_frame=${outputFrameCount},settb=1/${rate.numerator},setpts=N*${rate.denominator}`;
  return { rangeFrameCount, resamplePlayback, playbackStride, resample };
}
