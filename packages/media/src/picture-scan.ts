import type { Mp4FrameIndex } from './media-frame-index.js';
import { recipeInputArguments } from './probe.js';
import { MediaError, quietFfmpeg, runMediaTool } from './process.js';

const width = 32;
const height = 18;
const pixels = width * height;
const maxStillChange = 0.25;
const maxMatchingLumaError = 4;
const minMovingChange = 0.5;
const maxFindings = 32;
type FindingCode = 'near-black' | 'possible-freeze';
const maxFrames = 28800;
type Reference = {
  media: Mp4FrameIndex;
  frameAt: (frame: number, exclusiveEnd?: boolean) => number | undefined;
};

export async function scanPicture(
  media: Mp4FrameIndex,
  start: number,
  end: number,
  signal: AbortSignal,
  reference?: Reference,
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
  const raw = await decodeLuma(media, start, end, signal);
  const result = inspectFrames(raw, start, end, media);
  if (!reference || reference.media.path === media.path) return result;
  const spans = result.findings.filter((f) => f.code === 'possible-freeze');
  if (!spans.length) return result;
  const comparisons = await compareMotion(
    spans,
    raw,
    start,
    reference,
    signal,
    reference.media.fingerprint.sha256 === media.fingerprint.sha256,
  );
  const reviewFirst = spans
    .filter(
      (span) =>
        comparisons.get(span.startFrame)?.assessment === 'reference-moving',
    )
    .map((span) => span.startFrame);
  return {
    ...result,
    reviewFirst,
    findings: result.findings.map((finding) =>
      finding.code === 'possible-freeze'
        ? { ...finding, referenceMotion: comparisons.get(finding.startFrame) }
        : finding,
    ),
  };
}

async function decodeLuma(
  media: Mp4FrameIndex,
  start: number,
  end: number,
  signal: AbortSignal,
) {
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
  return raw;
}

type Motion = {
  assessment: 'reference-moving' | 'matching-low-motion' | 'inconclusive';
  reason?: string;
  startFrame?: number;
  endFrame?: number;
  referenceMeanChange?: number;
  exportMeanChange?: number;
  maxLumaError?: number;
};

async function compareMotion(
  spans: { startFrame: number; endFrame: number }[],
  raw: Buffer,
  start: number,
  reference: Reference,
  signal: AbortSignal,
  identicalBytes: boolean,
) {
  const result = new Map<number, Motion>();
  const aligned: {
    startFrame: number;
    endFrame: number;
    from: number;
    to: number;
  }[] = [];
  for (const span of spans) {
    const from = reference.frameAt(span.startFrame);
    const to = reference.frameAt(span.endFrame, true);
    if (from === undefined || to === undefined || to <= from + 1)
      result.set(span.startFrame, {
        assessment: 'inconclusive',
        reason: 'unaligned-reference',
      });
    else aligned.push({ ...span, from, to });
  }
  if (!aligned.length) return result;
  const first = aligned[0]!.from;
  const end = aligned.at(-1)!.to;
  const unavailable = (reason: string) => {
    for (const span of aligned)
      result.set(span.startFrame, { assessment: 'inconclusive', reason });
    return result;
  };
  if (end - first > maxFrames) return unavailable('reference-scan-limit');
  let preview: Buffer;
  try {
    preview =
      identicalBytes && first >= start && (end - start) * pixels <= raw.length
        ? raw.subarray((first - start) * pixels, (end - start) * pixels)
        : await decodeLuma(reference.media, first, end, signal);
  } catch {
    signal.throwIfAborted();
    await reference.media.checkSource();
    return unavailable('reference-scan-failed');
  }
  for (const { startFrame, endFrame, from, to } of aligned) {
    let minError = Infinity,
      maxError = 0,
      deliveredChange = 0,
      referenceChange = 0,
      peak = 0;
    for (let frame = from + 1; frame < to; frame++) {
      const offset = (frame - first) * pixels;
      let change = 0;
      for (let i = 0; i < pixels; i++) {
        change += Math.abs(
          preview[offset + i]! - preview[offset + i - pixels]!,
        );
      }
      peak = Math.max(peak, change / pixels);
      referenceChange += change;
    }
    for (let frame = startFrame; frame < endFrame; frame++) {
      const offset = (frame - start) * pixels;
      const sample = (reference.frameAt(frame)! - first) * pixels;
      let error = 0;
      for (let i = 0; i < pixels; i++) {
        error += Math.abs(preview[sample + i]! - raw[offset + i]!);
        if (frame === startFrame) continue;
        deliveredChange += Math.abs(
          raw[offset + i]! - raw[offset + i - pixels]!,
        );
      }
      minError = Math.min(minError, error / pixels);
      maxError = Math.max(maxError, error / pixels);
    }
    const count = (endFrame - startFrame - 1) * pixels;
    const referenceMeanChange = referenceChange / ((to - from - 1) * pixels);
    const exportMeanChange = deliveredChange / count;
    const assessment =
      minError <= maxMatchingLumaError && referenceMeanChange > minMovingChange
        ? 'reference-moving'
        : maxError <= maxMatchingLumaError && peak <= maxStillChange
          ? 'matching-low-motion'
          : 'inconclusive';
    result.set(startFrame, {
      assessment,
      startFrame: from,
      endFrame: to,
      referenceMeanChange,
      exportMeanChange,
      maxLumaError: maxError,
    });
  }
  return result;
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
    if (
      frame < end &&
      frame > start &&
      !dark &&
      delta <= pixels * maxStillChange
    )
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
