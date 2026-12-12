import type { Mp4FrameIndex } from './media-frame-index.js';
import { recipeInputArguments } from './probe.js';
import { MediaError, quietFfmpeg, runMediaTool } from './process.js';

const width = 32;
const height = 18;
const pixels = width * height;
const maxFindings = 32;
type FindingCode = 'near-black' | 'possible-freeze';
const maxFrames = 28800;

// Downsample every frame, preserving presentation order and VFR durations.
// These are review hints. A static title or a fade can legitimately trigger one.
export async function scanPicture(
  media: Mp4FrameIndex,
  start: number,
  end: number,
  signal: AbortSignal,
) {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > media.ticks.length ||
    end - start > maxFrames
  )
    throw new MediaError(
      'Choose a nonempty [start,end) frame range within the export, at most 28800 frames per scan.',
    );
  const raw = await runMediaTool(
    'ffmpeg',
    [
      ...quietFfmpeg,
      '-xerror',
      '-threads',
      '2',
      ...recipeInputArguments(),
      '-i',
      media.path,
      '-map',
      '0:' + media.stream,
      '-filter_threads',
      '1',
      '-vf',
      `trim=start_frame=${start}:end_frame=${end},scale=${width}:${height}:flags=area,format=gray`,
      '-fps_mode',
      'passthrough',
      '-threads',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    maxFrames * pixels,
    120000,
    { signal, stage: 'scanning export picture' },
  ).finally(() => media.checkSource());
  if (raw.length !== (end - start) * pixels)
    throw new MediaError(
      'Scan frame count differs from the decoded presentation index.',
    );
  return inspectFrames(raw, start, end, media);
}

function inspectFrames(
  raw: Buffer,
  start: number,
  end: number,
  media: Pick<Mp4FrameIndex, 'ticks' | 'end' | 'timeBase'>,
) {
  const tick = (i: number) => media.ticks[i] ?? media.end;
  const { numerator, denominator } = media.timeBase;
  const at = (i: number) => (tick(i) * numerator) / denominator;
  // Compare elapsed ticks directly so a half-second span survives rounding.
  const halfSecondTicks = Math.ceil(denominator / (2 * numerator));
  const findings: {
    code: FindingCode;
    startFrame: number;
    endFrame: number;
    startSeconds: number;
    endSeconds: number;
  }[] = [];
  let total = 0;
  function record(code: FindingCode, from: number, to: number) {
    total++;
    if (findings.length < maxFindings)
      findings.push({
        code,
        startFrame: from,
        endFrame: to,
        startSeconds: at(from),
        endSeconds: at(to),
      });
  }
  let black: number | undefined;
  let still: number | undefined;
  // The extra iteration closes runs that reach the exclusive end.
  for (let frame = start; frame <= end; frame++) {
    const offset = (frame - start) * pixels;
    let sum = 0,
      delta = 0;
    if (frame < end)
      for (let j = offset; j < offset + pixels; j++) {
        sum += raw[j]!;
        if (frame > start) delta += Math.abs(raw[j]! - raw[j - pixels]!);
      }
    const dark = frame < end && sum <= pixels * 5;
    if (dark) black ??= frame;
    else if (black !== undefined) {
      record('near-black', black, frame);
      black = undefined;
    }
    if (frame < end && frame > start && !dark && delta <= pixels * 0.25)
      still ??= frame - 1;
    else if (still !== undefined) {
      if (tick(frame) - tick(still) >= halfSecondTicks)
        record('possible-freeze', still, frame);
      still = undefined;
    }
  }
  return {
    startFrame: start,
    endFrame: end,
    total,
    omitted: total - findings.length,
    findings,
  };
}
