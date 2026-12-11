import { expect, it } from 'vitest';
import { playbackTiming } from './playback-timing.js';
import { previewLayers } from './preview-layers.js';
import type { VisualTransition } from './render.js';

const rate = { numerator: 30000, denominator: 1001 };
it.each([
  [30, true, 2],
  [31, true, 1],
  [60, false, 1],
  [120, false, 1],
] as const)(
  'plans a 60-frame range with %i output frames',
  (outputFrameCount, resamplePlayback, playbackStride) => {
    const grid = {
      startFrame: 17,
      endFrame: 77,
      outputFrameCount,
      outputFrameRate: rate,
    };
    expect(playbackTiming(grid, rate)).toMatchObject({
      rangeFrameCount: 60,
      resamplePlayback,
      playbackStride,
    });
    expect(playbackTiming(grid, undefined).playbackStride).toBe(1);
  },
);

it('scales text only in the preview and preserves the authored coordinates', () => {
  const clip = {
    clipId: 'title',
    timelineStartFrame: 0,
    sourceStartFrame: 0,
    frameCount: 2,
    x: 32,
    y: 24,
    text: { content: 'A', fontSize: 20 },
  };
  const original = structuredClone(clip);
  const options = {
    width: 640,
    height: 360,
    visualClips: [clip],
    previewAtSize: true,
  };
  const result = previewLayers(options, 320, 180);
  expect(result.visualClips[0]).toMatchObject({
    x: 16,
    y: 12,
    text: { fontSize: 10 },
  });
  expect(result.authoredVisuals).toEqual([original]);
  expect(result.transitions).toEqual([]);
});

it('scales transition placement and blur together without changing the source range', () => {
  const transition: VisualTransition = {
    afterClipId: 'a',
    layers: [
      {
        clipId: 'a',
        path: 'a.mp4',
        x: 40,
        timelineStartFrame: 10,
        sourceStartFrame: 3,
        frameCount: 6,
        ramp: {
          startFrame: 10,
          endFrame: 16,
          direction: 'out',
          style: { kind: 'blur', radius: 12 },
        },
      },
    ],
  };
  const options = { width: 640, height: 360, visualTransitions: [transition] };
  const original = structuredClone(transition);
  const preview = previewLayers({ ...options, previewAtSize: true }, 320, 180);
  expect(preview.transitions[0]!.layers[0]).toMatchObject({
    x: 20,
    sourceStartFrame: 3,
    ramp: { startFrame: 10, endFrame: 16, style: { kind: 'blur', radius: 6 } },
  });
  expect(preview.authoredTransitions).toEqual([original]);
  expect(previewLayers(options, 320, 180).transitions).toEqual([original]);
});

it('retains gaps when mapping sequential segments onto the project grid', () => {
  const { visualClips } = previewLayers(
    {
      width: 640,
      height: 360,
      segments: [
        { kind: 'gap', frameCount: 7 },
        {
          kind: 'clip',
          clipId: 'a',
          frameCount: 3,
          sourceStartFrame: 2,
          path: 'a.mp4',
        },
        { kind: 'gap', frameCount: 4 },
        {
          kind: 'clip',
          clipId: 'b',
          frameCount: 3,
          sourceStartFrame: 0,
          path: 'b.mp4',
        },
      ],
    },
    320,
    180,
  );
  expect(visualClips.map((clip) => clip.timelineStartFrame)).toEqual([7, 14]);
});
