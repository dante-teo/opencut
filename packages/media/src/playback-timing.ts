import type { VideoTimelineOptions } from './render.js';

type FrameGrid = {
  startFrame: number;
  endFrame: number;
  outputFrameCount: number;
  outputFrameRate: VideoTimelineOptions['frameRate'];
};

export function playbackBoundary(
  frame: number,
  project: VideoTimelineOptions['frameRate'],
  output: VideoTimelineOptions['frameRate'],
) {
  const ticks =
    BigInt(frame) * BigInt(project.denominator) * BigInt(output.numerator);
  const divisor = BigInt(project.numerator) * BigInt(output.denominator);
  return Number((ticks + divisor - 1n) / divisor);
}

export function playbackTiming(
  { startFrame, endFrame, outputFrameCount, outputFrameRate: rate }: FrameGrid,
  limit: VideoTimelineOptions['previewFrameRateLimit'],
  project?: VideoTimelineOptions['frameRate'],
) {
  const rangeFrameCount = endFrame - startFrame;
  const resamplePlayback =
    limit !== undefined &&
    (project
      ? project.numerator * rate.denominator >
        rate.numerator * project.denominator
      : outputFrameCount < rangeFrameCount);
  let playbackStride = 1;
  if (resamplePlayback && rangeFrameCount % outputFrameCount === 0) {
    const stride = rangeFrameCount / outputFrameCount;
    if (
      !project ||
      (startFrame % stride === 0 &&
        project.numerator * rate.denominator ===
          rate.numerator * project.denominator * stride)
    )
      playbackStride = stride;
  }
  const resample =
    (project
      ? `settb=1/${project.numerator},setpts=(N+${startFrame})*${project.denominator},`
      : '') +
    `fps=${rate.numerator}/${rate.denominator}:round=up:eof_action=pass,` +
    `tpad=stop_mode=clone:stop=1,trim=end_frame=${outputFrameCount},settb=1/${rate.numerator},setpts=N*${rate.denominator}`;
  return { rangeFrameCount, resamplePlayback, playbackStride, resample };
}
