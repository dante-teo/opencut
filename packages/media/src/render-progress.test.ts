import { RenderPerformance } from './render-performance.js';
import { describe, expect, it, vi } from 'vitest';
import { performance } from 'node:perf_hooks';
import {
  renderCompositionProgress,
  renderProgress,
  withExportProgress,
} from './render-progress.js';

describe('structured FFmpeg progress', () => {
  it('counts only rendered preview frames when the cache range starts earlier', () => {
    const report = vi.fn();
    const update = renderCompositionProgress(100, 120, report)!;
    for (const processedFrames of [20, 100, 109, 120, 600])
      update({ startFrame: 0, endFrame: 600, processedFrames });
    const events = report.mock.calls.map(([event]) => event);
    expect(events.map(({ processedFrames }) => processedFrames)).toEqual([
      0, 0, 0, 9, 20, 20,
    ]);
    expect(events.every(({ totalFrames }) => totalFrames === 20)).toBe(true);
    expect(events[1]?.range.processedFrames).toBe(20);
  });

  it('keeps reporting the active stage through quiet work and stops after failure', async () => {
    const report = vi.fn();
    vi.useFakeTimers();
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const attempt = withExportProgress(report, async (tracked) => {
        await withExportProgress(tracked, async (nested) => {
          const stage = renderProgress(120, nested, {
            stage: 'composition',
            indeterminate: true,
          });
          stage.start();
          now = 5000;
          vi.advanceTimersByTime(5000);
          now = 10000;
          vi.advanceTimersByTime(5000);
          stage.update(60);
          throw new Error('cancelled');
        });
      });
      await expect(attempt).rejects.toThrow('cancelled');
      expect(
        report.mock.calls.map(([event]) => [
          event.stage,
          event.exportElapsedSeconds,
          event.idleSeconds,
          event.heartbeat,
        ]),
      ).toEqual([
        ['preparation', 0, 0, undefined],
        ['composition', 0, 0, undefined],
        ['composition', 5, 5, true],
        ['composition', 10, 10, true],
        ['composition', 10, 0, undefined],
      ]);
      expect(report.mock.calls[2]?.[0]).toMatchObject({
        remainingSeconds: null,
      });
      now = 20000;
      vi.advanceTimersByTime(10000);
      expect(report).toHaveBeenCalledTimes(5);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it('cancels quiet work after a throwing heartbeat and waits for cleanup', async () => {
    vi.useFakeTimers();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const cause = new Error('heartbeat observer');
    let cleaned = false;
    try {
      const attempt = withExportProgress(
        (event) => {
          if (event.heartbeat) throw cause;
        },
        async (_report, signal) => {
          try {
            await new Promise<void>((_resolve, reject) => {
              signal!.addEventListener(
                'abort',
                () => reject(new Error('stopped')),
                { once: true },
              );
            });
          } finally {
            await Promise.resolve();
            cleaned = true;
          }
        },
      );
      const result = expect(attempt).rejects.toMatchObject({ cause });
      clock.mockReturnValue(5000);
      vi.advanceTimersByTime(5000);
      await result;
      expect(cleaned).toBe(true);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it('leaves a successful render successful after a throwing ready listener', async () => {
    const warning = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => {});
    try {
      const result = await withExportProgress(
        (event) => {
          if (event.stage === 'ready') throw new Error('ready observer');
        },
        async (report) => {
          renderProgress(1, report, { stage: 'ready' }).update(1);
          return 'published';
        },
      );
      expect(result).toBe('published');
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('ready observer'),
      );
    } finally {
      warning.mockRestore();
    }
  });

  it('parses split/coalesced CRLF records, ignores unknown fields and keeps progress monotonic', () => {
    const callback = vi.fn();
    const progress = renderProgress(20, callback);
    progress.start();
    progress.chunk(Buffer.from('fra'));
    progress.chunk(Buffer.from('me=5\r\nfps=30\r\nprogress=cont'));
    expect(callback).toHaveBeenCalledTimes(1);
    progress.chunk(
      Buffer.from(
        'inue\r\nframe=2\nprogress=continue\nframe=N/A\nprogress=continue\n',
      ),
    );
    progress.chunk(
      Buffer.from(
        'frame=99999999999999999999\nprogress=continue\nframe=25\nprogress=end\n',
      ),
    );
    progress.verifying();
    const events = callback.mock.calls.map(([event]) => event);
    expect(events.map((event) => event.processedFrames)).toEqual([
      0, 5, 5, 5, 5, 20, 20,
    ]);
    expect(events[0]).toMatchObject({
      event: 'progress',
      phase: 'rendering',
      percent: 0,
      remainingSeconds: null,
    });
    expect(events[1]).toMatchObject({
      percent: 25,
      totalFrames: 20,
      remainingSeconds: expect.any(Number),
    });
    expect(events.at(-1)).toMatchObject({
      phase: 'verifying',
      percent: 100,
      remainingSeconds: null,
    });
    for (const event of events) {
      expect(event.elapsedSeconds).toBeGreaterThanOrEqual(0);
      expect(JSON.parse(JSON.stringify(event))).toEqual(event);
    }
  });
});

it('reports concurrent picture work separately from elapsed render time', () => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const timing = new RenderPerformance();
    const first = timing.beginRange(0, 10);
    now = 1000;
    const second = timing.beginRange(10, 20);
    const layer = timing.beginLayer('label', 'text-raster');
    now = 2000;
    layer();
    second();
    now = 3000;
    first();
    timing.beginOutput();
    now = 5000;
    timing.beginVerification();
    now = 6000;
    expect(timing.report()).toMatchObject({
      timelineSeconds: 6,
      stages: {
        prepareAndStageSeconds: 3,
        outputPassSeconds: 2,
        verificationSeconds: 1,
      },
      detail: {
        peakPictureWorkers: 2,
        pictureWorkerSeconds: 4,
        slowestPictureRanges: [
          { startFrame: 0, seconds: 3 },
          { startFrame: 10, seconds: 1 },
        ],
        slowestLayerStages: [
          { clipId: 'label', stage: 'text-raster', seconds: 1 },
        ],
      },
    });
  } finally {
    clock.mockRestore();
  }
});
