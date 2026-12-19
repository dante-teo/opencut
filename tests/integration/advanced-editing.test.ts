import { fraction } from '../fixture-values.js';
import { it, expect } from 'vitest';
import { speedRamp, timeRemap } from '@opencut/sdk';
const base = { id: 'ramp', at: 0, asset: 'source', frameRate: 24 };
const ramp = {
  ...base,
  duration: 24,
  sourceIn: 0,
  startSpeed: fraction(1, 2),
  endSpeed: fraction(3, 2),
  steps: 4,
};

it('integrates speed at exact NTSC boundaries and rejects unsupported mappings', () => {
  const clips = speedRamp({
    ...ramp,
    frameRate: fraction(30000, 1001),
  });
  expect(clips.map((c) => c.at)).toEqual([0, 6, 12, 18]);
  expect(clips[0]!.speed).toEqual(fraction(5, 8));
  expect(clips.at(-1)!.sourceOut).toEqual(fraction(1001, 1250));
  for (const [i, c] of clips.slice(1).entries())
    expect(c.sourceIn).toEqual(clips[i]!.sourceOut);
  for (const [frame, source] of [
    [0, 6],
    [2, 2],
    [2, 1],
    [2, 15],
  ] as const)
    expect(() =>
      timeRemap({
        ...base,
        points: [
          { frame: 0, source: 2 },
          { frame, source },
        ],
      }),
    ).toThrow();
  expect(() => speedRamp({ ...ramp, steps: 25 })).toThrow();
  expect(() => speedRamp({ ...ramp, duration: 300, steps: 129 })).toThrow();
});

it('keeps exact source offsets across uneven steps of a slowing ramp', () => {
  const clips = speedRamp({
    ...ramp,
    at: 7,
    sourceIn: 12,
    duration: 5,
    steps: 2,
    startSpeed: ramp.endSpeed,
    endSpeed: ramp.startSpeed,
    muted: false,
  });
  // At frame 2 the speed has fallen from 1.5 to 1.1. The first two
  // frames consume 2.6 source frames, so the join is at 14.6 / 24 s.
  const joinTime = fraction(73, 120);
  expect(clips).toMatchObject([
    {
      at: 7,
      muted: false,
      sourceIn: fraction(1, 2),
      sourceOut: joinTime,
      speed: fraction(13, 10),
    },
    {
      at: 9,
      muted: false,
      sourceIn: joinTime,
      sourceOut: fraction(17, 24),
      speed: fraction(4, 5),
    },
  ]);
});
