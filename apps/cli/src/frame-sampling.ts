import {
  compareTimes,
  rationalTime,
  type FrameRate,
  type RationalTime,
} from '@opencut/core';
import { fileFingerprintSchema, matchesFingerprint } from '@opencut/core/video';
import type { Mp4FrameIndex } from '@opencut/media';
import { nativeKernels } from '@opencut/media/native-kernels';
import { readJsonArgument } from './json-argument.js';
import { parseFrameIndex, UsageError } from './usage.js';

export function mp4PresentationTime(media: Mp4FrameIndex, ticks: number) {
  return rationalTime(
    BigInt(ticks) * BigInt(media.timeBase.numerator),
    BigInt(media.timeBase.denominator),
  );
}

export function frameBoundaryLookup(
  length: number,
  at: (frame: number) => RationalTime,
  rate?: FrameRate,
) {
  if (rate) {
    const { framePosition } = nativeKernels();
    return (time: RationalTime, after = false) => {
      const { floor, ceil } = framePosition(time, rate);
      return Math.min(length, after ? floor + 1 : ceil);
    };
  }
  return (time: RationalTime, after = false) => {
    let low = 0;
    let high = length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const relation = compareTimes(at(mid), time);
      if (relation < 0 || (after && relation === 0)) low = mid + 1;
      else high = mid;
    }
    return low;
  };
}

export function renderReportObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new UsageError('Expected an OpenCut render report object.');
  return value as Record<string, unknown>;
}

export async function readContactRenderReport(
  file: string | undefined,
  media: Mp4FrameIndex | undefined,
  signal: AbortSignal,
) {
  if (file === undefined) return;
  const report = renderReportObject(
    await readJsonArgument('render-report', file, signal),
  );
  if (media) {
    const expected = fileFingerprintSchema.safeParse(report.outputFingerprint);
    if (!expected.success)
      throw new UsageError(
        'Render report has no valid output fingerprint. Use the JSON from a new render or supply --definition for timeline context.',
      );
    await media.checkSource();
    if (
      !matchesFingerprint(media.fingerprint, expected.data) ||
      report.frameCount !== media.ticks.length
    )
      throw new UsageError(
        'Render report does not match this MP4. Supply the report for this export.',
      );
  }
  return report;
}

export function sampleImageSize(value: string | undefined) {
  const size = parseFrameIndex('size', value ?? '320');
  if (size < 64 || size > 640)
    throw new UsageError('--size must be between 64 and 640.');
  return size;
}

export function frameIndices(
  flag: 'frames' | 'boundaries',
  value: string | undefined,
) {
  return value?.split(',').map((item) => parseFrameIndex(flag, item.trim()));
}
