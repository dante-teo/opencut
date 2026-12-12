import { describe, expect, it } from 'vitest';
import { seededVariation } from '@opencut/shared';
import {
  burst,
  spring,
  cueProgress,
  pulse,
  reflow,
  typeWave,
} from './recipes.js';

const cue = { start: 4, end: 20 };
const random = (id: string) => seededVariation(8042, id);
const emit = { ...cue, random, id: 'contact', radius: 60 };
const layout = {
  ...cue,
  from: (i: number) => ({ x: i, y: 0 }),
  to: (i: number) => ({ x: i + 10, y: 0, angle: 90, scale: 2 }),
};
describe('sampled motion recipes', () => {
  it('settles exactly after a bounded overshoot', () => {
    expect(spring(3, 4, 24)).toBe(0);
    expect(spring(12, 4, 24)).toBeGreaterThan(1);
    expect(spring(12, 4, 24, 'snappy')).toBeLessThan(spring(12, 4, 24));
    expect(spring(24, 4, 24)).toBe(1);
  });
  it('clamps stagger to the cue and returns to rest after a pulse', () => {
    expect([0, 12, 16, 20, 21].map((t) => cueProgress(t, cue, 0.5))).toEqual([
      0, 0, 0.75, 1, 1,
    ]);
    expect([0, 4, 8, 20, 30].map((t) => pulse(t, 4, 8, 20))).toEqual([
      0, 0, 1, 0, 0,
    ]);
  });
  it('reverses the lead without reversing identity', () => {
    const wave = { ...cue, rise: 25, reverse: true };
    expect(typeWave(10, 2, wave).map((p) => [p.i, p.opacity])).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(typeWave(20, 2, wave)[0]?.transform).toBe(
      'translate(0 0) rotate(0)',
    );
  });
  it('keeps the center pair together and bends perpendicular to travel', () => {
    const poses = reflow(12, 4, {
      ...layout,
      arc: 0.25,
      order: 'center',
      spread: 0.5,
    });
    expect(poses.map((p) => p.x)).toEqual([0, 6, 7, 3]);
    expect(poses[1]).toMatchObject({ angle: 45, y: 2.5, scale: 1.5 });
    expect(reflow(20, 1, layout)[0]).toMatchObject({
      x: 10,
      y: 0,
      angle: 90,
      scale: 2,
    });
  });
  it('starts a lone reversed item immediately and keeps particle age linear', () => {
    expect(reflow(12, 1, { ...layout, order: 'reverse' })[0]?.x).toBe(5);
    const fixed = { ...emit, random: () => 0 };
    const linear = burst(12, 1, { ...fixed, easing: 'linear' })[0]!;
    const eased = burst(12, 1, fixed)[0]!;
    expect(eased.x).toBeGreaterThan(linear.x);
    expect(eased.opacity).toBe(linear.opacity);
  });
  it('replays seeded motion without previous frames or shared state', () => {
    const first = burst(12.5, 16, emit);
    expect(burst(20, 16, emit).every((p) => p.opacity === 0)).toBe(true);
    expect(burst(0, 16, emit).every((p) => p.opacity === 0)).toBe(true);
    expect(burst(12.5, 16, { ...emit, id: 'reply' })).not.toEqual(first);
    expect(burst(12.5, 16, emit)).toEqual(first);
  });
  it('rejects unbounded counts and empty windows before sampling', () => {
    for (const count of [257, 0, 1.5, Infinity])
      expect(() => burst(4, count, emit)).toThrow(RangeError);
    expect(() => pulse(4, 4, 4, 8)).toThrow(RangeError);
    expect(() => typeWave(8, 2, { ...cue, rise: 0, spread: 1 })).toThrow(
      RangeError,
    );
    expect(() => reflow(NaN, 1, layout)).toThrow(RangeError);
  });
});
