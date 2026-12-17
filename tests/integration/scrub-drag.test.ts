import { expect, it } from 'vitest';
import { dragUntilScrub } from './scrub-drag.js';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('keeps dragging until the proxy appears, even after many moves', async () => {
  const offsets: number[] = [];
  const started = gate();
  const release = gate();
  let reads = 0;
  const result = dragUntilScrub(
    async (offset) => {
      offsets.push(offset);
      if (offsets.length === 46) {
        started.resolve();
        await release.promise;
      }
    },
    async () => (++reads === 46 ? 'proxy' : ''),
  );
  await started.promise;
  expect(reads).toBe(45);
  release.resolve();
  await expect(result).resolves.toBe('proxy');
  expect(offsets).toEqual(Array.from({ length: 46 }, (_, i) => 1 - (i % 2)));
});

it('stops moving on observation failure or guard expiry', async () => {
  const guard = new AbortController();
  let moves = 0;
  const move = async () => {
    moves++;
  };
  await expect(
    dragUntilScrub(
      move,
      async () => {
        guard.abort();
        return 'late proxy';
      },
      guard.signal,
    ),
  ).rejects.toThrow('No scrub proxy');
  await expect(
    dragUntilScrub(move, async () => {
      throw new Error('page closed');
    }),
  ).rejects.toThrow('page closed');
  expect(moves).toBe(2);
});

it.each(['move', 'source'])(
  'rejects while %s is still pending',
  async (held) => {
    const started = gate();
    const release = gate();
    const guard = new AbortController();
    const steps: string[] = [];
    const step = async (name: string) => {
      steps.push(name);
      if (held === name) {
        started.resolve();
        await release.promise;
      }
    };
    const result = dragUntilScrub(
      () => step('move'),
      async () => {
        await step('source');
        return 'proxy';
      },
      guard.signal,
    );
    await started.promise;
    guard.abort();
    try {
      await expect(result).rejects.toThrow('No scrub proxy');
    } finally {
      release.resolve();
    }
    expect(steps).toEqual(held === 'move' ? ['move'] : ['move', 'source']);
  },
);
