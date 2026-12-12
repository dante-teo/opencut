import { it, expect } from 'vitest';
import { inspectClock } from './video-audit.js';
it('reports missing, repeated and irregular presentation times without relying on frame numbers', () => {
  const ticks = [0, 10, 20, 20, 60, 65];
  const issues: string[] = [];
  inspectClock(
    {
      ticks,
      timeBase: { numerator: 1, denominator: 600 },
      frameClock: ticks.map((pts, i) => ({
        pts: i === 1 ? undefined : pts,
        duration: 10,
      })),
    },
    60,
    (_, reason) => issues.push(reason),
  );
  expect(issues).toEqual([
    'missing-pts',
    'non-monotonic',
    'possible-gap',
    'irregular-pacing',
  ]);
});
