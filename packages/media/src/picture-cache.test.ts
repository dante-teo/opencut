import { expect, it } from 'vitest';
import { cachePicture } from './picture-cache.js';
import type { PictureCache } from './picture-cache.js';

const rate = { numerator: 30, denominator: 1 };
const ranges = Array.from({ length: 4 }, (_, index) => ({
  key: String(index),
  startFrame: index * 3,
  endFrame: (index + 1) * 3,
}));
const unexpectedEncode = async () => {
  throw new Error('The supplied cache entries should be reused.');
};
const cache = (materialize: PictureCache['materialize']): PictureCache => ({
  backend: 'scheduler-test',
  sourceIdentity: () => 'fixture',
  materialize,
});

function gate() {
  let open!: () => void;
  const waiting = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, waiting };
}

it('admits later picture ranges as each worker finishes and assembles in timeline order', async () => {
  const first = gate();
  const later = gate();
  const completed: number[] = [];
  const execution = cachePicture(
    ranges,
    cache(async (key) => {
      if (key === '0') await first.waiting;
      if (key === '3') later.open();
      return { path: '/fixture/range-' + key + '.mkv', reused: true };
    }),
    rate,
    undefined,
    unexpectedEncode,
    ({ startFrame }) => completed.push(startFrame),
    2,
  );
  await later.waiting;
  expect(completed.slice(0, 2)).toEqual([3, 6]);
  first.open();
  const result = await execution;
  expect(result.ranges.map(({ startFrame }) => startFrame)).toEqual([
    0, 3, 6, 9,
  ]);
  expect(result.concat.match(/range-\d/g)).toEqual([
    'range-0',
    'range-1',
    'range-2',
    'range-3',
  ]);
});

it('stops new picture ranges on failure and waits for active cache cleanup', async () => {
  const cause = new Error('Failed range');
  const started: string[] = [];
  let stopped = false;
  const execution = cachePicture(
    ranges,
    cache(async (key, _encode, signal) => {
      started.push(key);
      if (key === '1') throw cause;
      await new Promise<void>((resolve) =>
        signal!.addEventListener('abort', () => resolve(), { once: true }),
      );
      await Promise.resolve();
      stopped = true;
      throw new Error('Sibling stopped');
    }),
    rate,
    undefined,
    unexpectedEncode,
    undefined,
    2,
  );
  await expect(execution).rejects.toBe(cause);
  expect(started).toEqual(['0', '1']);
  expect(stopped).toBe(true);
});
