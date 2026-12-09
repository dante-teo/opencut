import { describe, expect, it } from 'vitest';
import { evaluateVisual, gradePixels } from '@opencut/shared';
import type { ColorGrade, VisualKeyframes } from '@opencut/shared';
import { createRenderVisualSampler, nativeKernels } from './native-kernels.js';

describe('Rust render kernels', () => {
  it('returns perfect correlation for identical audio samples', () => {
    const samples = Float32Array.from(
      { length: 48_000 },
      (_, index) =>
        0.2 * Math.sin(index * 0.02) + 0.1 * Math.sin(index * index * 0.07123),
    );
    expect(
      nativeKernels().matchAudioSamples(samples, samples, 0),
    ).toMatchObject({
      start: 0,
      correlation: 1,
    });
  });

  it('grades a borrowed RGBA range with the same rounding and alpha as the portable helper', () => {
    const grade: ColorGrade = {
      exposure: 0.18,
      temperature: -0.37,
      tint: 0.44,
      contrast: 1.4,
      saturation: 0.73,
      curve: [
        { input: 0.15, output: 0.21 },
        { input: 0.63, output: 0.77 },
      ],
    };
    const bytes = Buffer.alloc(4098);
    bytes.set([17], 0);
    bytes.set([37], bytes.length - 1);
    const pixels = bytes.subarray(1, -1);
    for (let i = 0; i < pixels.length; i++)
      pixels[i] = (Math.imul(i, i + 13) ^ (i >> 3)) & 255;
    pixels.set([63, 91, 170, 0], 12);
    const expected = new Uint8ClampedArray(pixels);
    gradePixels(expected, grade);
    nativeKernels().gradeRgba(pixels, grade);
    expect(pixels).toEqual(Buffer.from(expected));
    expect([...pixels.subarray(12, 16)]).toEqual([63, 91, 170, 0]);
    expect([bytes[0], bytes.at(-1)]).toEqual([17, 37]);
  });

  it('keeps exact keyframe boundaries on a clip-local clock', () => {
    const time = (numerator: number, denominator: number) => ({
      numerator,
      denominator,
    });
    const keys: VisualKeyframes = {
      x: [
        { time: time(0, 1), value: 0, easing: 'ease-in-out' },
        {
          time: time(1001, 30000),
          value: 20,
          easing: { type: 'cubic-bezier', x1: 0.1, y1: 0.2, x2: 0.6, y2: 0.9 },
          curve: [0.15, 0.75],
        },
        { time: time(2002, 30000), value: 100, easing: 'linear' },
      ],
    };
    const sample = createRenderVisualSampler();
    const start = time(1001, 30000);
    const visual = { x: -10 };
    for (const at of [
      time(0, 1),
      time(1001, 30000),
      time(2001, 30000),
      time(2002, 30000),
      time(5005, 60000),
      time(3003, 30000),
      time(9_007_199_254_740_821, 9_007_199_254_740_837),
    ]) {
      expect(sample(visual, keys, at, start)).toEqual(
        evaluateVisual(visual, keys, at, start),
      );
    }
    expect(sample(visual, keys, time(2002, 30000), start).x).toBe(20);
  });

  it('compares wide project times and maps fractions without losing precision', () => {
    const { compareTimelineTimes, framePosition, mapTimelinePosition } =
      nativeKernels();
    const max = Number.MAX_SAFE_INTEGER;
    const a = { numerator: max - 1, denominator: max };
    const b = { numerator: max - 2, denominator: max - 1 };
    expect(compareTimelineTimes(a, b)).toBe(1);
    expect(framePosition(a, { numerator: 30000, denominator: 1001 })).toEqual({
      floor: 29,
      ceil: 30,
      aligned: false,
      safe: true,
    });
    const speed = { numerator: 2, denominator: 3 };
    const { numerator, denominator } = mapTimelinePosition(b, a, a, speed);
    const offset = BigInt(b.denominator) * BigInt(a.denominator) * 3n;
    expect(denominator).toBe(offset * BigInt(a.denominator));
    expect(numerator).toBe(
      BigInt(a.numerator) * offset - 2n * BigInt(a.denominator),
    );
  });

  it('validates retiming and fade spans without rounding at the render boundary', () => {
    const { validRenderClocks } = nativeKernels();
    const max = Number.MAX_SAFE_INTEGER;
    const time = (numerator: number, denominator = 1) => ({
      numerator,
      denominator,
    });
    const rate = time(30);
    const fadeOut = { duration: time(1, max), from: 1, to: 0 };
    const audio = {
      frameCount: 30,
      fadeIn: { duration: time(max - 1, max), from: 0, to: 1 },
      fadeOut,
    };
    expect(validRenderClocks([], [audio], rate)).toBe(true);
    expect(
      validRenderClocks(
        [],
        [{ ...audio, fadeOut: { ...fadeOut, duration: time(2, max) } }],
        rate,
      ),
    ).toBe(false);
    expect(
      validRenderClocks(
        [],
        [{ ...audio, fadeIn: { ...audio.fadeIn, to: 0.5 } }],
        rate,
      ),
    ).toBe(false);
    expect(
      validRenderClocks(
        [],
        [{ frameCount: 30, fadeIn: { duration: time(1), from: 0, to: 0.5 } }],
        rate,
      ),
    ).toBe(true);

    const retiming = {
      timelineStart: time(max - 2, max - 1),
      timelineEnd: time(max - 1, max),
      sourceIn: time(0),
      sourceOut: time(1),
      speed: time(1, 4),
    };
    expect(
      validRenderClocks([retiming], [{ frameCount: 0, retiming }], rate),
    ).toBe(true);
    expect(
      validRenderClocks([], [{ frameCount: 0, retiming, fadeOut }], rate),
    ).toBe(false);
    for (const speed of [
      time(1, 0),
      time(1, -1),
      time(1, 4.5),
      time(1, 5),
      time(5),
    ]) {
      expect(validRenderClocks([{ ...retiming, speed }], [], rate)).toBe(false);
    }
  });

  it('plans audio clip boundaries, fades and keyframes on one exact sample grid', () => {
    const { planAudioSampleWindows } = nativeKernels();
    const time = (numerator: number, denominator = 1) => ({
      numerator,
      denominator,
    });
    const offset = time(1, 96000);
    const nearFrame = time(
      Number.MAX_SAFE_INTEGER - 1,
      Number.MAX_SAFE_INTEGER,
    );
    const sample = (a: ReturnType<typeof time>, b = time(0), sign = 1n) => {
      const denominator = BigInt(a.denominator) * BigInt(b.denominator);
      const numerator =
        BigInt(a.numerator) * BigInt(b.denominator) +
        sign * BigInt(b.numerator) * BigInt(a.denominator);
      return Number((96000n * numerator + denominator) / (2n * denominator));
    };
    for (const rate of [time(24), time(30000, 1001), time(60000, 1001)]) {
      const clips = Array.from({ length: 128 }, (_, index) => {
        const frame = index * 7;
        const retiming =
          index % 2
            ? {
                timelineStart: time(frame + 1, 96000),
                timelineEnd: time(frame + 96001, 96000),
                sourceIn: nearFrame,
                sourceOut: time(3, 2),
                speed: time(1, 2),
              }
            : undefined;
        return {
          frameCount: 35,
          timelineStartFrame: frame,
          sourceStartFrame: frame + 19,
          ...(retiming && { retiming }),
          fadeIn: { duration: offset, from: 0, to: 1 },
          fadeOut: { duration: nearFrame, from: 1, to: 0 },
          gainKeys: [
            { time: offset, value: 0.3 },
            { time: time(1, 7), value: 1 },
          ],
        };
      });
      const planned = planAudioSampleWindows(clips, rate);
      const frameTime = (frame: number) =>
        time(frame * rate.denominator, rate.numerator);
      for (const [index, clip] of clips.entries()) {
        const start =
          clip.retiming?.timelineStart ?? frameTime(clip.timelineStartFrame);
        const end =
          clip.retiming?.timelineEnd ??
          frameTime(clip.timelineStartFrame + clip.frameCount);
        const timelineStart = sample(start);
        const timelineEnd = sample(end);
        const sourceStart = sample(
          clip.retiming?.sourceIn ?? frameTime(clip.sourceStartFrame),
        );
        expect(planned[index]).toEqual({
          timelineStart,
          timelineEnd,
          sourceStart,
          sourceEnd: clip.retiming
            ? sample(clip.retiming.sourceOut)
            : sourceStart + timelineEnd - timelineStart,
          attack: sample(start, offset) - timelineStart,
          release: sample(end, nearFrame, -1n) - timelineStart,
          gainSamples: clip.gainKeys.map(
            ({ time }) => sample(start, time) - timelineStart,
          ),
        });
      }
    }
    expect(() =>
      planAudioSampleWindows(
        [
          {
            timelineStartFrame: 0,
            sourceStartFrame: Number.MAX_SAFE_INTEGER,
            frameCount: 1,
          },
        ],
        time(24),
      ),
    ).toThrow(/exact 48 kHz sample grid/);
  });
});

describe('Rust export and revision kernels', () => {
  it('measures luma using the same grid for small and uneven RGB frames', () => {
    const before = Buffer.alloc(27);
    const after = Buffer.from(before);
    after.fill(255, 24);
    const { error, expectedMean, actualMean, regions } =
      nativeKernels().compareLuma(before, after, 9, 1);
    expect(error).toBeCloseTo(255 / 9, 12);
    expect(expectedMean).toBe(0);
    expect(actualMean).toBe(error);
    expect(regions.expected).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(regions.actual[7]).toBeCloseTo(255, 12);
    expect(() => nativeKernels().compareLuma(before, after, 8, 1)).toThrow(
      'Luma comparison needs two complete RGB frames.',
    );
  });

  it('keeps half-open picture ranges and authored layer order at a cut', () => {
    const range = (startFrame: number, endFrame: number) => ({
      startFrame,
      endFrame,
    });
    expect(
      nativeKernels().picturePartitions(
        [range(5, 10), range(3, 7), range(0, 5), range(7, 7)],
        4,
        12,
      ),
    ).toEqual([
      { ...range(4, 5), active: [1, 2] },
      { ...range(5, 7), active: [0, 1] },
      { ...range(7, 10), active: [0] },
      { ...range(10, 12), active: [] },
    ]);
    expect(
      nativeKernels().planPictureSplice([0, 5, 10, 15], [range(9, 11)], 20),
    ).toEqual([
      { ...range(0, 5), action: 'copy' },
      { ...range(5, 15), action: 'encode' },
      { ...range(15, 20), action: 'copy' },
    ]);
  });

  it('flags a layer-order edit and combines it with an overlapping audio edit', () => {
    const dependency = (
      id: string,
      kind: string,
      key: string,
      startFrame: number,
      endFrame: number,
    ) => ({ id, kind, key, startFrame, endFrame });
    const plate = dependency('plate', 'picture', 'a', 0, 10);
    const graphic = dependency('card', 'graphic', 'b', 0, 10);
    const audio = dependency('dialogue', 'audio', 'voice', 5, 10);
    const before = {
      frameCount: 10,
      picture: [plate, graphic],
      audio: [audio],
      pictureSettingsKey: 'image',
      audioSettingsKey: 'sound',
    };
    expect(
      nativeKernels().compareRevisionRanges(before, {
        ...before,
        picture: [graphic, plate],
        audio: [{ ...audio, key: 'new voice' }],
      }),
    ).toEqual({
      aligned: true,
      ranges: [
        {
          startFrame: 0,
          endFrame: 5,
          affects: 'picture',
          reasons: ['graphic card', 'picture plate'],
        },
        {
          startFrame: 5,
          endFrame: 10,
          affects: 'both',
          reasons: ['audio dialogue', 'graphic card', 'picture plate'],
        },
      ],
    });
  });
});
