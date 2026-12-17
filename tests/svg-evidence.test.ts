import { it, expect } from 'vitest';
import {
  assertBedTone,
  comparePose,
  contactFrame,
  measureCue,
  combContrast,
} from './integration/svg-evidence.ts';
it('rejects the wrong pose and a missing or late flash or transient', () => {
  const dark = Buffer.alloc(720 * 800 * 3),
    light = Buffer.alloc(dark.length, 255);
  comparePose(dark, Buffer.alloc(dark.length, 3));
  expect(() => comparePose(dark, light)).toThrow();
  const sparse = Buffer.from(dark);
  sparse.fill(255, 0, 300);
  comparePose(dark, dark, sparse);
  expect(() => comparePose(dark, sparse, sparse)).toThrow(/Motion error/);
  const visual = contactFrame(
    new Map([
      [41, dark],
      [42, light],
    ]),
  );
  expect(visual).toBe(42);
  expect(() => contactFrame(new Map([[42, dark]]))).toThrow();
  const tone = (frame: number) =>
    new Float32Array(48000 * 2).fill(0.2, frame * 1600, frame * 1600 + 480);
  expect(measureCue(42, visual, tone(42))).toEqual({ audio: 42, visual: 42 });
  expect(() => measureCue(42, visual, tone(44))).toThrow();
  expect(() => measureCue(42, 44, tone(42))).toThrow();
});
it('distinguishes resolved bars from enlarged gray pixels', () => {
  const strip = Buffer.alloc(96 * 3, 127);
  expect(combContrast(strip, 96, 0, 0)).toBe(0);
  for (let i = 0; i < strip.length; i += 9) strip.fill(255, i, i + 3);
  expect(combContrast(strip, 96, 0, 0)).toBeGreaterThan(100);
});
it('rejects stale or silent music beds', () => {
  const samples = Float32Array.from(
    { length: 24000 },
    (_, i) => 0.1 * Math.sin((2 * Math.PI * 220 * i) / 48000),
  );
  assertBedTone(samples, 220);
  expect(() => assertBedTone(samples, 330)).toThrow();
  expect(() => assertBedTone(samples.fill(0), 220)).toThrow();
});
