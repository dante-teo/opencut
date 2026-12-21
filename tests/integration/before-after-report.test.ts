import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('before-after-report', () => {
  const report = readFileSync(
    new URL('../../docs/review-audio-measurements.md', import.meta.url),
    'utf8',
  );
  expect(report).toContain('09c7bfd7128d6ff6724aa4b108b9d6d463fb57a5');
  const rows = report
    .split('\n')
    .map((line) => line.split('|').map((cell) => cell.trim()));
  for (const [source, peak, warning] of [
    ['Original CLI', '+1.0', 'above-limit'],
    ['Fixed CLI', '-2.0', 'none'],
    ['FFmpeg stereo', '-2.0', 'n/a'],
    ['FFmpeg mono', '+1.0', 'n/a'],
  ]) {
    expect(rows.find((row) => row[1] === source)?.slice(2, 5)).toEqual([
      peak,
      '-2.0',
      warning,
    ]);
  }
});
