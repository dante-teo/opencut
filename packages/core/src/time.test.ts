import { describe, expect, it } from 'vitest';
import { nativeKernels } from '@opencut/media/native-kernels';
import {
  addTimes,
  compareTimes,
  frameTime,
  rationalTime,
  subtractTimes,
} from './index.js';

describe('exact rational time', () => {
  it.each([
    [0, { numerator: 0, denominator: 1 }],
    [1, { numerator: 1001, denominator: 30000 }],
    [30, { numerator: 1001, denominator: 1000 }],
    [30000, { numerator: 1001, denominator: 1 }],
  ])('converts frame %i at 30000/1001 without rounding', (frame, expected) => {
    expect(frameTime(frame, { numerator: 30000, denominator: 1001 })).toEqual(
      expected,
    );
  });

  it.each([
    [0n, 0n],
    [5n, 0n],
    [0n, -7n],
    [5n, -7n],
  ])(
    'rejects invalid denominators before reducing %s/%s',
    (numerator, denominator) => {
      expect(() => rationalTime(numerator, denominator)).toThrow(
        new RangeError('Time denominator must be positive.'),
      );
    },
  );

  it('reduces large exact values before checking JSON limits', () => {
    const max = BigInt(Number.MAX_SAFE_INTEGER);
    expect(rationalTime(0n, max * max)).toEqual({
      numerator: 0,
      denominator: 1,
    });
    const expected = { numerator: Number(max), denominator: Number(max - 1n) };
    expect(rationalTime(max * max, (max - 1n) * max)).toEqual(expected);
    expect(() => rationalTime(max + 1n, 1n)).toThrow(RangeError);
    expect(() => rationalTime(1n, max + 1n)).toThrow(RangeError);
    expect(() => rationalTime(-1n, 3n)).toThrow(RangeError);
    expect(() =>
      subtractTimes({ numerator: 1, denominator: 3 }, expected),
    ).toThrow(RangeError);
  });

  it('validates both denominators and safe integers when planning on a native clock', () => {
    const { framePosition } = nativeKernels();
    const at = { numerator: 1001, denominator: 30_000 };
    const rate = { numerator: 30_000, denominator: 1001 };
    expect(framePosition(at, rate)).toMatchObject({
      floor: 1,
      ceil: 1,
      aligned: true,
    });
    expect(() =>
      framePosition({ ...at, denominator: -1 }, { ...rate, denominator: -1 }),
    ).toThrow('Timeline frame denominators must be positive.');
    expect(() =>
      framePosition({ ...at, numerator: Number.MAX_SAFE_INTEGER + 1 }, rate),
    ).toThrow('a safe nonnegative time and a positive rate');
  });

  it('preserves exact sums, differences, and native ordering across scaled fractions', () => {
    for (let i = 1n; i <= 64n; i++) {
      const left = rationalTime(i * 31n, 127n * 31n);
      const right = rationalTime((i + 1n) * 11n, 127n * 11n);
      const step = { numerator: 1, denominator: 127 };
      expect(compareTimes(left, right)).toBe(-1);
      expect(
        compareTimes(left, {
          numerator: Number(i * 31n),
          denominator: 127 * 31,
        }),
      ).toBe(0);
      expect(subtractTimes(right, left)).toEqual(step);
      expect(addTimes(left, step)).toEqual(right);
    }
  });

  it('supports integral and other fractional frame rates', () => {
    expect(frameTime(1, { numerator: 24, denominator: 1 })).toEqual({
      numerator: 1,
      denominator: 24,
    });
    expect(frameTime(1, { numerator: 60000, denominator: 1001 })).toEqual({
      numerator: 1001,
      denominator: 60000,
    });
    expect(frameTime(48000, { numerator: 48000, denominator: 1 })).toEqual({
      numerator: 1,
      denominator: 1,
    });
  });

  it('compares unreduced fractions exactly', () => {
    expect(
      compareTimes(
        { numerator: 2, denominator: 4 },
        { numerator: 1, denominator: 2 },
      ),
    ).toBe(0);
    expect(
      compareTimes(
        { numerator: 3, denominator: 4 },
        { numerator: 1, denominator: 2 },
      ),
    ).toBe(1);
  });

  it('does not lose precision in large intermediate products', () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(
      compareTimes(
        { numerator: max, denominator: max - 1 },
        { numerator: max - 1, denominator: max - 2 },
      ),
    ).toBe(-1);
    expect(frameTime(max, { numerator: max, denominator: max - 1 })).toEqual({
      numerator: max - 1,
      denominator: 1,
    });
    expect(() => frameTime(max, { numerator: 2, denominator: 3 })).toThrow(
      RangeError,
    );
  });

  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid frame index %s',
    (frame) => {
      expect(() =>
        frameTime(frame, { numerator: 30, denominator: 1 }),
      ).toThrow();
    },
  );

  it.each([
    { numerator: 0, denominator: 1 },
    { numerator: 30, denominator: 0 },
    { numerator: -30, denominator: 1 },
    { numerator: 29.97, denominator: 1 },
    { numerator: 30, denominator: Infinity },
  ])('rejects invalid frame rate %j', (rate) => {
    expect(() => frameTime(1, rate)).toThrow();
  });
});
