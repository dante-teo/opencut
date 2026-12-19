import { compareTimes, frameTime } from '@opencut/core';
import { expect, it } from 'vitest';
import example from './fixtures/regional-color-neutral.json' with { type: 'json' };

const { frame, spatial, stages, comparisons } = example.colorAnalysis;

it('puts the proposal’s neutral patch on the declared frame and delivery rectangle', () => {
  const [fps, fpsDenominator] = frame.frameRate;
  const [tick, scale] = frame.timeBase;
  const pts = { numerator: frame.pts * tick!, denominator: scale! };
  const rate = { numerator: fps!, denominator: fpsDenominator! };
  expect(compareTimes(frameTime(frame.deliveryFrame, rate), pts)).toBe(0);
  expect(pts.numerator / pts.denominator).toBe(frame.actualSeconds);

  const project = (point: number[]) =>
    spatial.processedToDelivery
      .slice(0, 2)
      .map(([a, b, offset]) => a! * point[0]! + b! * point[1]! + offset!);
  const [x, y, w, h] = spatial.roi;
  expect(spatial.originalToProcessed).toEqual([
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]);
  expect(spatial.originalPolygon.map(project)).toEqual([
    [x, y],
    [x! + w!, y],
    [x! + w!, y! + h!],
    [x, y! + h!],
  ]);
  const { total, valid, outside, unknown, mixed, occluded } = spatial.pixels;
  expect(total).toBe(w! * h!);
  expect(valid + outside + unknown + mixed + occluded).toBe(total);
  expect(spatial.coverage).toBe(valid / total);
});

it('checks the three neutral-gray comparisons independently of a decoder', () => {
  const levels = new Map(
    Object.entries(stages).map(([name, stage]) => {
      const y = name === 'delivery' ? 0.216 : 0.125;
      expect(stage.meanLinearRgb).toEqual([y, y, y]);
      expect(stage.meanY).toBe(y);
      expect(stage.meanSaturation).toBe(0);
      return [name, y] as const;
    }),
  );
  expect(comparisons.map(({ from, to }) => [from, to])).toEqual([
    ['original', 'processed'],
    ['processed', 'delivery'],
    ['original', 'delivery'],
  ]);
  for (const comparison of comparisons) {
    const from = levels.get(comparison.from)!;
    const to = levels.get(comparison.to)!;
    expect(comparison.count).toBe(spatial.pixels.valid);
    expect(comparison.deltaY).toBeCloseTo(to - from, 6);
    for (const delta of comparison.deltaRgb)
      expect(delta).toBeCloseTo(to - from, 6);
    const l1 = 116 * Math.cbrt(from) - 16;
    const l2 = 116 * Math.cbrt(to) - 16;
    expect(comparison.deltaLStar).toBeCloseTo(l2 - l1, 4);
    // For neutral grays CIEDE2000 reduces to its lightness term.
    const distance = ((l1 + l2) / 2 - 50) ** 2;
    const difference =
      Math.abs(l2 - l1) / (1 + (0.015 * distance) / Math.sqrt(20 + distance));
    for (const value of Object.values(comparison.deltaE00))
      expect(value).toBeCloseTo(difference, 2);
  }
});
