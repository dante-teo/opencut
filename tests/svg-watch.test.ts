/// <reference lib="es2024.promise" />
import { afterEach, expect, it, vi } from 'vitest';
import {
  watchVideo,
  type VideoWatchStatus,
} from '../packages/core/src/video-watch.ts';
const doubles = vi.hoisted(() => ({ compile: vi.fn(), render: vi.fn() }));
vi.mock('../packages/core/src/video-files.ts', () => ({
  compileVideoInput: doubles.compile,
}));
vi.mock('../packages/core/src/video-compiler.ts', () => ({
  compiledExecutionPlan: async () => ({}),
}));
vi.mock('../packages/core/src/render-sources.ts', () => ({
  withRenderSources: doubles.render,
}));
afterEach(() => vi.useRealTimers());
it('publishes only the corrected generation when an obsolete render ignores cancellation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const invalid = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<AbortSignal>(),
    release = Promise.withResolvers<void>(),
    ready = Promise.withResolvers<void>();
  doubles.compile
    .mockRejectedValueOnce(Error('shape.ts'))
    .mockResolvedValue({ project: {} });
  doubles.render
    .mockImplementationOnce(async (_: unknown, signal: AbortSignal) => {
      entered.resolve(signal);
      await release.promise;
      return { path: 'obsolete' };
    })
    .mockResolvedValue({ path: 'latest' });
  const events: VideoWatchStatus[] = [];
  const watcher = await watchVideo('examples/roll/edit.sequence.ts', {
    onStatus(event) {
      events.push(event);
      if (event.status === 'error') invalid.resolve();
      if (event.status === 'ready') ready.resolve();
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(180);
    await invalid.promise;
    expect(events.at(-1)).toMatchObject({
      status: 'error',
      error: expect.stringContaining('shape.ts'),
    });
    watcher.refresh();
    await vi.advanceTimersByTimeAsync(180);
    const signal = await entered.promise;
    watcher.refresh();
    watcher.refresh();
    expect(signal.aborted).toBe(true);
    expect(events.at(-1)).toMatchObject({ status: 'compiling', generation: 4 });
    expect(doubles.render).toHaveBeenCalledTimes(1);
    expect(events.some((event) => event.status === 'ready')).toBe(false);
    release.resolve();
    await vi.advanceTimersByTimeAsync(180);
    await ready.promise;
    expect(events.filter((e) => e.status === 'ready')).toMatchObject([
      { generation: 4, current: { playback: { path: 'latest' } } },
    ]);
  } finally {
    release.resolve();
    await watcher.close();
  }
});
