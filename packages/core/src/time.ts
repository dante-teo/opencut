import { timeDifferenceNumerator } from '@opencut/shared';
import { z } from 'zod';

const natural = z.int().nonnegative();
const positive = z.int().positive();

export const timeSchema = z.strictObject({
  numerator: natural,
  denominator: positive,
});

export const frameRateSchema = z.strictObject({
  numerator: positive,
  denominator: positive,
});

export type RationalTime = z.infer<typeof timeSchema>;
export type FrameRate = z.infer<typeof frameRateSchema>;

export function authoredFrameRate(rate: number | FrameRate): FrameRate {
  return typeof rate === 'number' ? { numerator: rate, denominator: 1 } : rate;
}

export function compareTimes(a: RationalTime, b: RationalTime): -1 | 0 | 1 {
  timeSchema.parse(a);
  timeSchema.parse(b);
  return compareValidatedTimes(a, b);
}

export function compareValidatedTimes(
  a: RationalTime,
  b: RationalTime,
): -1 | 0 | 1 {
  const delta =
    a.denominator === b.denominator
      ? a.numerator - b.numerator
      : timeDifferenceNumerator(a, b);
  return delta < 0 ? -1 : delta > 0 ? 1 : 0;
}

export function frameTime(frame: number, rate: FrameRate): RationalTime {
  natural.parse(frame);
  frameRateSchema.parse(rate);
  return rationalTime(
    BigInt(frame) * BigInt(rate.denominator),
    BigInt(rate.numerator),
  );
}

export function rationalTime(
  numerator: bigint,
  denominator: bigint,
): RationalTime {
  if (numerator < 0n) throw new RangeError('Time must not be negative.');
  if (denominator <= 0n)
    throw new RangeError('Time denominator must be positive.');
  let a = numerator;
  let b = denominator;
  while (b !== 0n) [a, b] = [b, a % b];
  numerator /= a;
  denominator /= a;
  if (
    numerator > BigInt(Number.MAX_SAFE_INTEGER) ||
    denominator > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new RangeError('Time cannot be represented by safe JSON integers.');
  }
  return { numerator: Number(numerator), denominator: Number(denominator) };
}

export function multiplyRatios(a: RationalTime, b: RationalTime): RationalTime {
  return rationalTime(
    BigInt(a.numerator) * BigInt(b.numerator),
    BigInt(a.denominator) * BigInt(b.denominator),
  );
}

export function divideRatios(a: RationalTime, b: RationalTime): RationalTime {
  return multiplyRatios(a, {
    numerator: b.denominator,
    denominator: b.numerator,
  });
}

export function addTimes(a: RationalTime, b: RationalTime): RationalTime {
  timeSchema.parse(a);
  timeSchema.parse(b);
  return rationalTime(
    BigInt(a.numerator) * BigInt(b.denominator) +
      BigInt(b.numerator) * BigInt(a.denominator),
    BigInt(a.denominator) * BigInt(b.denominator),
  );
}

export function subtractTimes(a: RationalTime, b: RationalTime): RationalTime {
  timeSchema.parse(a);
  timeSchema.parse(b);
  return subtractValidatedTimes(a, b);
}

export function subtractValidatedTimes(
  a: RationalTime,
  b: RationalTime,
): RationalTime {
  return rationalTime(
    timeDifferenceNumerator(a, b),
    BigInt(a.denominator) * BigInt(b.denominator),
  );
}
