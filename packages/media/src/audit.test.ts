import { it, expect } from 'vitest';
import { auditMatch } from './audit-audio.js';
import { measurePicture, pictureInspector } from './audit-picture.js';
it('groups blank intervals, intentional holds, fades and isolated seams with exclusive ends', () => {
  const s = pictureInspector((i) => i / 10, new Set([3, 5, 10]));
  let last: Buffer | undefined;
  for (const [i, level] of [
    40, 20, 10, 0, 0, 255, 255, 255, 255, 255, 90,
  ].entries()) {
    const frame = Buffer.alloc(50, level);
    s.push(i, measurePicture(frame, last));
    last = frame;
  }
  s.push(11);
  expect(s.spans.map((v) => [v.start, v.end, v.reason])).toContainEqual([
    3,
    5,
    'near-black',
  ]);
  expect(s.spans.map((v) => [v.start, v.end, v.reason])).toContainEqual([
    5,
    10,
    'near-white',
  ]);
  expect(s.spans.map((v) => [v.start, v.end, v.reason])).toContainEqual([
    5,
    10,
    'possible-freeze',
  ]);
  expect(s.seams.get(5)?.difference).toBe(255);
});
it('does not trust repeated peaks, silent or very quiet references', () => {
  const ref = Float32Array.from({ length: 1024 }, (_, i) => Math.sin(i * i));
  const pcm = new Float32Array(4096);
  pcm.set(ref, 500);
  pcm.set(ref, 1800);
  expect(auditMatch(ref, pcm, 500, 48000, 2).confidence).toBe('low');
  expect(
    auditMatch(ref, new Float32Array(4096), 500, 48000, 2).confidence,
  ).toBe('low');
  expect(
    auditMatch(
      ref.map((v) => v * 0.0001),
      pcm,
      500,
      48000,
      2,
    ).confidence,
  ).toBe('low');
});

it('does not certify a delayed tone when the only alignment is zero', () => {
  const tone = Float32Array.from(
    { length: 48000 },
    (_, i) => 0.25 * Math.sin((i * Math.PI) / 24),
  );
  const delayed = new Float32Array(48000);
  delayed.set(tone.subarray(0, 45600), 2400);
  const result = auditMatch(tone, delayed, 0, 48000, 2);
  expect(result.correlation).toBeGreaterThan(0.97);
  expect(result).toMatchObject({ searchable: false, confidence: 'low' });
  expect(
    auditMatch(tone.subarray(7200, 40800), delayed, 7200, 48000, 2).confidence,
  ).toBe('low');
});
