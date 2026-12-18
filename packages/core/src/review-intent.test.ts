import { expect, it, vi } from 'vitest';
import { reviewSpeech } from './audio-review.js';
import { inspectVideoLayout, reviewLayout } from './video-layout.js';
import { auditOptionsSchema } from './video-audit.js';

vi.mock('@opencut/media', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@opencut/media')>()),
  rasterizeTextLayer: async () => ({
    ink: [{ left: -10, right: 10, top: -5, bottom: 5 }],
  }),
}));
const signal = new AbortController().signal;
const span = { startFrame: 0, endFrame: 6 };
const layout = auditOptionsSchema.parse({
  layout: {
    insets: { left: 10 },
    protectedRegions: [
      { id: 'face', ...span, left: 0, top: 0, right: 20, bottom: 100 },
    ],
    offscreen: [{ clipId: 'caption', startFrame: 0, endFrame: 1 }],
    permittedOverlaps: [
      { regionId: 'face', clipId: 'caption', startFrame: 2, endFrame: 6 },
    ],
  },
}).layout!;
it('reports transformed caption ink and only suppresses the named check during its interval', async () => {
  const plan = {
    frameCount: 3,
    width: 100,
    height: 100,
    frameRate: { numerator: 30, denominator: 1 },
    visualClips: [
      {
        clipId: 'caption',
        timelineStartFrame: 0,
        frameCount: 3,
        text: {},
        x: -45,
        opacity: 1,
      },
    ],
  } as unknown as Parameters<typeof reviewLayout>[0];
  const video = {
    project: { clips: [] },
    resolveRender: async () => plan,
    layoutAssertions: [
      {
        kind: 'inside',
        id: 'required',
        target: { clip: 'caption' },
        required: true,
        tolerance: 0,
      },
    ],
  } as unknown as Parameters<typeof inspectVideoLayout>[0];
  expect(await inspectVideoLayout(video)).toMatchObject({
    ok: false,
    checks: [
      { passed: false, required: true, framesChecked: 3, deviationPixels: 5 },
    ],
  });
  const result = await reviewLayout(
    plan,
    layout,
    6,
    (i) => Math.floor(i / 2),
    signal,
  );
  expect(result).toMatchObject([
    {
      clipId: 'caption',
      classification: 'heuristic',
      reason: 'possible-obstruction',
      startFrame: 0,
      endFrame: 2,
      evidence: { region: { id: 'face' } },
    },
    {
      classification: 'confirmed',
      reason: 'outside-safe-area',
      startFrame: 1,
      endFrame: 6,
      evidence: {
        actualBounds: { left: -5, right: 15 },
        expectedBounds: { left: 10 },
      },
    },
    {
      classification: 'confirmed',
      reason: 'clipped-text',
      startFrame: 1,
      endFrame: 6,
    },
  ]);
});
it('does not certify a flattened delivery', async () => {
  expect(
    await reviewLayout(undefined, layout, 6, (i) => i, signal),
  ).toMatchObject([{ classification: 'unavailable', ...span }]);
});
const speech = auditOptionsSchema.parse({
  audioReview: {
    expectedSpeech: [
      { ...span, id: 'line', thresholdDbfs: -20, minimumSeconds: 0.3 },
    ],
  },
}).audioReview!;
const at = (i: number) => i / 10;
function pcm(values: number[]) {
  return {
    rate: 10,
    count: values.length,
    read: async (start: number, n: number) =>
      Float32Array.from(values.slice(start, start + Math.min(2, n))),
  };
}
it('distinguishes a dip, exact threshold and sustained low level across decoder blocks', async () => {
  expect(
    await reviewSpeech(speech, at, signal, pcm([0, 0, 0.1, 0.01, 0, 0])),
  ).toMatchObject([
    {
      classification: 'heuristic',
      id: 'line',
      start: 0.3,
      end: 0.6,
      peakDbfs: expect.closeTo(-40),
    },
  ]);
});
it('exempts a pause without inventing missing samples', async () => {
  const intent = {
    ...speech,
    intentionalPauses: [{ id: 'pause', startFrame: 2, endFrame: 4 }],
  };
  expect(await reviewSpeech(intent, at, signal, pcm(Array(6).fill(0)))).toEqual(
    [],
  );
  expect(await reviewSpeech(speech, at, signal)).toMatchObject([
    { classification: 'unavailable' },
  ]);
  expect(await reviewSpeech(speech, at, signal, pcm([0, 0, 0]))).toMatchObject([
    { classification: 'heuristic', peakDbfs: null, end: 0.3 },
    { classification: 'unavailable', start: 0.3 },
  ]);
});
it.each([3359, 3360])(
  'checks the inclusive 70 ms boundary at %i samples',
  async (length) => {
    const data = new Float32Array(4800);
    data.fill(1, length);
    const issues = await reviewSpeech(
      {
        expectedSpeech: [
          {
            id: 'line',
            startFrame: 0,
            endFrame: 1,
            minimumSeconds: 0.07,
            thresholdDbfs: -60,
          },
        ],
        intentionalPauses: [],
      },
      at,
      signal,
      {
        rate: 48000,
        count: data.length,
        read: async (i, n) => data.slice(i, i + n),
      },
    );
    expect(issues).toHaveLength(length === 3360 ? 1 : 0);
  },
);
