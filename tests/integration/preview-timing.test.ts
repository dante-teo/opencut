import { expect, it } from 'vitest';
import { ExportEstimate } from '../../packages/media/src/export-estimate.js';
import { previewLayers } from '../../packages/media/src/preview-layers.js';
import type { RenderProgress } from '../../packages/media/src/render-progress.js';
import type { VideoTimelineOptions } from '../../packages/media/src/render.js';
import {
  interpolateColor,
  sampleMotion,
} from '../../packages/shared/src/motion.js';

function project(count: number): VideoTimelineOptions {
  return {
    width: 1920,
    height: 1080,
    frameRate: { numerator: 30000, denominator: 1001 },
    frameCount: count * 12,
    output: 'synthetic.mp4',
    previewAtSize: true,
    segments: Array.from({ length: count }, (_, i) => [
      { kind: 'gap' as const, frameCount: 2 },
      {
        kind: 'clip' as const,
        clipId: String(i),
        path: 'synthetic.mp4',
        sourceStartFrame: i,
        frameCount: 10,
      },
    ]).flat(),
  };
}

function progress(
  stage: NonNullable<RenderProgress['stage']>,
  processedFrames: number,
  totalFrames: number,
): RenderProgress {
  return {
    event: 'progress',
    phase: 'rendering',
    stage,
    processedFrames,
    totalFrames,
    percent: (100 * processedFrames) / totalFrames,
    elapsedSeconds: 0,
    remainingSeconds: null,
  };
}

it.each([1, 33, 256])('preserves timing for %i placements', (count) => {
  const options = project(count);
  const original = structuredClone(options);
  const preview = previewLayers(options, 480, 270);
  expect(preview.previewScale).toBe(0.25);
  const timing = preview.visualClips.map((clip) => [
    clip.timelineStartFrame,
    clip.sourceStartFrame,
    clip.frameCount,
  ]);
  const expected = Array.from({ length: count }, (_, i) => [12 * i + 2, i, 10]);
  expect(timing).toEqual(expected);
  expect(options).toEqual(original);
  const ranges = Array.from({ length: count }, (_, i) => ({
    startFrame: i * 12,
    endFrame: (i + 1) * 12,
  }));
  const estimate = new ExportEstimate();
  const visualClips = preview.authoredVisuals;
  estimate.plan({ ...options, visualClips }, ranges, 4);
  const event = progress('composition', 0, options.frameCount);
  expect(estimate.observe(event, 0, 0).activeRanges).toBe(0);
  for (const range of ranges) estimate.activate(range.startFrame);
  expect(estimate.observe(event, 1, 0).activeRanges).toBe(count);
  for (const [i, range] of ranges.entries()) {
    estimate.finish(range.startFrame, i % 2 ? 'rendered' : 'reused');
    estimate.finish(range.startFrame, 'rendered');
  }
  const completed = estimate.observe(event, 2, 0);
  expect(completed).toMatchObject({
    activeRanges: 0,
    completedRanges: count,
    reusedRanges: Math.ceil(count / 2),
    remainingRanges: 0,
  });
  let previous = completed.percent!;
  for (const i of [0, 1, 50, 99, 100]) {
    const value = estimate.observe(progress('encoding', i, 100), i + 3, 0);
    expect(value.percent).toBeGreaterThanOrEqual(previous);
    expect(value.completedRanges).toBe(count);
    previous = value.percent!;
  }
  expect(previous).toBeLessThan(100);
  const ready = estimate.observe(progress('ready', 100, 100), 104, 0);
  expect(ready.percent).toBe(100);
});

it('preserves motion and alpha across repeated seeks', () => {
  const channel = {
    keys: [
      { at: 0, value: 0 },
      { at: 12, value: 1 },
    ],
    cycle: { mode: 'ping-pong' as const, duration: 12 },
  };
  const colors = [0, 6, 12, 18, 24, 6].map((frame) =>
    interpolateColor('#000000', '#ffffff', sampleMotion(channel, frame)),
  );
  expect(colors).toEqual([
    '#000000ff',
    '#bcbcbcff',
    '#ffffffff',
    '#bcbcbcff',
    '#000000ff',
    '#bcbcbcff',
  ]);
  expect(interpolateColor('#ff000000', '#0000ffff', 0.5)).toBe('#0000ff80');
});
