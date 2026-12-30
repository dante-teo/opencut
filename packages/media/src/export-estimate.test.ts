import { describe, it, expect } from 'vitest';
import { ExportEstimate } from './export-estimate.js';
import type { RenderProgress } from './render-progress.js';
import type { VideoTimelineOptions } from './render.js';
const base: VideoTimelineOptions = {
  width: 1920,
  height: 1080,
  frameRate: { numerator: 60, denominator: 1 },
  output: 'out.mp4',
  frameCount: 100,
};
const ranges = [
  { startFrame: 0, endFrame: 50 },
  { startFrame: 50, endFrame: 100 },
];
function event(stage: RenderProgress['stage'], n = 0): RenderProgress {
  return {
    stage: stage!,
    event: 'progress',
    phase: 'rendering',
    processedFrames: n,
    totalFrames: 100,
    percent: n,
    elapsedSeconds: 0,
    remainingSeconds: null,
  };
}
describe('whole invocation estimates', () => {
  it('does not turn early encoder progress into a total ETA during a heartbeat or a mux switch', () => {
    const e = new ExportEstimate();
    e.plan(base, ranges);
    for (let i = 0; i <= 5; i++)
      expect(
        e.observe(event('encoding', i), i / 4, 0).estimatedRemainingSeconds,
      ).toBeNull();
    expect(
      e.observe({ ...event('encoding', 5), heartbeat: true }, 3, 1.75)
        .estimatedRemainingSeconds,
    ).toBeNull();
    expect(
      e.observe(event('encoding', 12), 3, 0).estimatedRemainingSeconds,
    ).toBeGreaterThan(0);
    expect(
      e.observe(event('muxing', 13), 4, 0).estimatedRemainingSeconds,
    ).toBeNull();
  });
  it('converges on stable encoding, loses confidence on a slowdown and stops counting down', () => {
    const estimate = new ExportEstimate();
    expect(estimate.observe(event('preparation'), 0, 0).percent).toBeNull();
    estimate.plan(base);
    for (let t = 0; t <= 8; t++) {
      const v = estimate.observe(event('encoding', t * 10), t, 0);
      if (t >= 2) expect(v.estimatedRemainingSeconds).toBe(11 - t);
      if (t === 8) expect(v.confidence).toBe('high');
    }
    expect(estimate.observe(event('encoding', 81), 10, 0).reason).toBe(
      'unstable-throughput',
    );
    expect(
      estimate.observe({ ...event('encoding', 81), heartbeat: true }, 45, 35),
    ).toMatchObject({
      estimatedRemainingSeconds: null,
      suspectedStall: true,
      reason: 'stalled-progress',
    });
    expect(
      estimate.observe(event('verification', 100), 50, 0).percent,
    ).toBeLessThan(100);
    expect(estimate.observe(event('ready', 100), 51, 0).percent).toBe(100);
  });
  it.each([0, 1, 2])(
    'counts %i verified hits once with parallel completions',
    (hits) => {
      const e = new ExportEstimate();
      e.plan(base, ranges, 2);
      e.activate(0);
      e.activate(50);
      expect(e.observe(event('composition'), 0, 0).activeRanges).toBe(2);
      let prior = 0;
      for (const [i, r] of ranges.entries()) {
        const status = i < hits ? 'reused' : 'rendered';
        e.finish(r.startFrame, status);
        e.finish(r.startFrame, status);
        const v = e.observe(event('composition'), i + 1, 0);
        expect(v.completedRanges).toBe(i + 1);
        expect(v.reusedRanges).toBe(Math.min(i + 1, hits));
        expect(v.percent).toBeGreaterThan(prior);
        prior = v.percent!;
      }
      expect(prior).toBeLessThan(50);
    },
  );
  it('reserves unseen browser work and never counts intermediate writes twice', () => {
    const estimate = new ExportEstimate();
    estimate.plan(
      {
        ...base,
        visualClips: [
          {
            clipId: 'three',
            path: 'scene',
            sourceStartFrame: 0,
            timelineStartFrame: 50,
            frameCount: 50,
            graphic: {
              width: 1920,
              height: 1080,
              bundleKey: 'a',
              key: 'g',
              durationFrames: 50,
            },
          },
        ],
      },
      ranges,
      2,
    );
    estimate.finish(0, 'rendered');
    const opening = estimate.observe(event('composition', 50), 1, 0);
    expect(opening.reason).toBe('unobserved-renderer');
    expect(opening.percent).toBeLessThan(15);
    estimate.capture('three', 25);
    const capture = estimate.observe(
      { ...event('graphics', 25), detail: 'browser-capture' },
      30,
      0,
    );
    expect(
      estimate.observe(
        { ...event('graphics', 25), detail: 'intermediate-writing' },
        31,
        0,
      ).percent,
    ).toBe(capture.percent);
    expect(capture.bottleneck).toBe('browser-capture');
  });
});

it('keeps browser throughput separate from the unobserved encoder', () => {
  const e = new ExportEstimate();
  e.plan({
    ...base,
    visualClips: [0, 1].map((i) => ({
      clipId: String(i),
      path: 'scene',
      sourceStartFrame: 0,
      timelineStartFrame: i * 50,
      frameCount: 50,
      graphic: {
        width: 1920,
        height: 1080,
        bundleKey: 'shared',
        key: 'g',
        durationFrames: 50,
      },
    })),
  });
  e.capture('0', 5, true);
  expect(e.observe(event('graphics', 5), 0, 0).reason).toBe(
    'unobserved-renderer',
  );
  for (let i = 1; i <= 9; i++) {
    e.capture('0', 5);
    const result = e.observe(event('graphics', 5 + i * 5), i, 0);
    if (i >= 3) {
      expect(result.estimatedRemainingSeconds).toBeNull();
      expect(result.reason).toBe('unobserved-stage');
      expect(result.confidence).toBe('unknown');
    }
  }
  e.capture('1', 5);
  expect(e.observe(event('graphics', 5), 20, 0).reason).toBe(
    'unobserved-stage',
  );
});

it.each([
  [2071, 50, 100, 225],
  [2671, 93, 148, 270],
])(
  'withholds cross-stage estimates for a %i-frame composition',
  (frames, sample, encodeAt, readyAt) => {
    const e = new ExportEstimate();
    e.plan({ ...base, frameCount: frames }, [
      { startFrame: 0, endFrame: frames },
    ]);
    e.activate(0);
    for (let time = 0; time <= sample; time++) {
      const processedFrames = Math.floor((frames * time) / encodeAt);
      const v = e.observe(
        {
          ...event('composition'),
          processedFrames,
          totalFrames: frames,
          range: { startFrame: 0, endFrame: frames, processedFrames },
        },
        time,
        0,
      );
      expect(v.reason).toBe('unobserved-stage');
      expect(v.estimatedRemainingSeconds).toBeNull();
    }
    e.finish(0, 'rendered');
    for (let t = 0; t <= 10; t++) {
      const v = e.observe(
        {
          ...event('encoding'),
          processedFrames: Math.floor((frames * t) / (readyAt - encodeAt)),
          totalFrames: frames,
        },
        encodeAt + t,
        0,
      );
      if (t < 4) expect(v.estimatedRemainingSeconds).toBeNull();
      else
        expect(
          Math.abs(v.estimatedRemainingSeconds! - (readyAt - encodeAt - t)),
        ).toBeLessThan(8);
    }
    expect(
      e.observe(event('verification', 50), readyAt - 1, 0)
        .estimatedRemainingSeconds,
    ).toBeNull();
    expect(
      e.observe(event('ready', 100), readyAt, 0).estimatedRemainingSeconds,
    ).toBe(0);
  },
);
