import { nativeKernels } from '@opencut/media/native-kernels';
import type { z } from 'zod';
import {
  addTimes,
  compareTimes,
  frameTime,
  frameRateSchema,
  rationalTime,
} from './time.js';
import type { FrameRate, RationalTime } from './time.js';

/** FFprobe and saved source bounds have microsecond precision. */
export function exceedsSourceDuration(
  end: RationalTime,
  duration: number | RationalTime,
) {
  const seconds =
    typeof duration === 'number'
      ? duration
      : duration.numerator / duration.denominator;
  return end.numerator / end.denominator > seconds + 0.000001;
}

export const clipSpeedSchema = frameRateSchema.refine(
  (speed) =>
    compareTimes(speed, { numerator: 1, denominator: 4 }) >= 0 &&
    compareTimes(speed, { numerator: 4, denominator: 1 }) <= 0,
  'Clip speed must be between 0.25× and 4×.',
);
export type ClipSpeed = z.infer<typeof clipSpeedSchema>;

const normalSpeed: Readonly<ClipSpeed> = Object.freeze({
  numerator: 1,
  denominator: 1,
});

interface ClipTiming {
  timelineStart: RationalTime;
  sourceIn: RationalTime;
  sourceOut: RationalTime;
  speed?: ClipSpeed | undefined;
}

export function clipSpeed(
  clip: Pick<ClipTiming, 'speed'>,
): Readonly<ClipSpeed> {
  return clip.speed ?? normalSpeed;
}

const zero = { numerator: 0, denominator: 1 };

/** Keep intermediate clock arithmetic exact even when it exceeds JSON precision. */
function mapPosition(
  time: RationalTime,
  from: RationalTime,
  to: RationalTime,
  rate: ClipSpeed,
) {
  return nativeKernels().mapTimelinePosition(time, from, to, rate);
}

export function clipDuration(clip: ClipTiming): RationalTime {
  const { numerator, denominator } = clipSpeed(clip);
  const duration = mapPosition(clip.sourceOut, clip.sourceIn, zero, {
    numerator: denominator,
    denominator: numerator,
  });
  return rationalTime(duration.numerator, duration.denominator);
}

export function clipTimelineEnd(clip: ClipTiming): RationalTime {
  return addTimes(clip.timelineStart, clipDuration(clip));
}

export function clipSourcePosition(
  clip: ClipTiming,
  timelineTime: RationalTime,
): { numerator: bigint; denominator: bigint } {
  return mapPosition(
    timelineTime,
    clip.timelineStart,
    clip.sourceIn,
    clipSpeed(clip),
  );
}

/** Convert to the decoder's nanosecond clock after exact source mapping. */
export function sourceOriginNanoseconds(
  clip: ClipTiming,
  timelineTime: RationalTime = zero,
) {
  return nativeKernels().sourceOriginNanoseconds(
    timelineTime,
    clip.timelineStart,
    clip.sourceIn,
    clipSpeed(clip),
  );
}

/** Sample a source on the project frame grid, including exact speed and trim. */
export function sampleClipSourceFrame(
  clip: ClipTiming,
  timelineFrame: number,
  rate: FrameRate,
) {
  const time = clipSourcePosition(clip, frameTime(timelineFrame, rate));
  if (time.numerator < 0n)
    throw new RangeError('Cannot sample before the start of the source.');
  const frame =
    (time.numerator * BigInt(rate.numerator)) /
    (time.denominator * BigInt(rate.denominator));
  if (frame > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RangeError('Source frame exceeds the supported frame range.');
  return Number(frame);
}

export function clipSourceTime(
  clip: ClipTiming,
  timelineTime: RationalTime,
): RationalTime {
  const { numerator, denominator } = clipSourcePosition(clip, timelineTime);
  return rationalTime(numerator, denominator);
}

/** Device sampling can approximate positions too precise for a JSON fraction. */
export function sampleClipSourceTime(
  clip: ClipTiming,
  timelineTime: RationalTime,
): RationalTime {
  const { numerator, denominator } = clipSourcePosition(clip, timelineTime);
  try {
    return rationalTime(numerator, denominator);
  } catch (error) {
    if (!(error instanceof RangeError) || numerator < 0n) throw error;
    const limit =
      BigInt(Number.MAX_SAFE_INTEGER) / (numerator / denominator + 1n);
    const scale = limit < 1_000_000_000n ? limit || 1n : 1_000_000_000n;
    return rationalTime(
      (2n * numerator * scale + denominator) / (2n * denominator),
      scale,
    );
  }
}

/** Parse a decimal multiplier or a numerator/denominator ratio without floating-point rounding. */
export function parseClipSpeed(value: string): ClipSpeed {
  const input = value.trim();
  const ratio = /^(\d+)\/(\d+)$/.exec(input);
  const decimal = /^(\d*)(?:\.(\d+))?$/.exec(input);
  const fraction = decimal?.[2] ?? '';
  if (input.length > 64 || (!ratio && (!decimal || (!decimal[1] && !fraction))))
    throw new RangeError(
      'Enter a speed between 0.25 and 4 as a decimal or ratio.',
    );
  const numerator = BigInt(ratio ? ratio[1]! : decimal![1] + fraction);
  const denominator = ratio
    ? BigInt(ratio[2]!)
    : 10n ** BigInt(fraction.length);
  if (
    denominator === 0n ||
    numerator * 4n < denominator ||
    numerator > denominator * 4n
  )
    throw new RangeError('Clip speed must be between 0.25× and 4×.');
  return rationalTime(numerator, denominator);
}
