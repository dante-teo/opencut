import { expect, it } from 'vitest';
import { decideRange, inspectPictureRanges } from './render-range-plan.js';
import { estimateStorage, storageStages } from './render-storage.js';

const range = { startFrame: 5, endFrame: 12, key: 'one' };
it('distinguishes pending recipes, verified pictures and duplicate scheduled work', () => {
  const earlier = new Map([
    ['one', { status: 'rebuild', reason: 'missing' } as const],
  ]);
  const pending = { ...range, pending: ['clip'] };
  expect(decideRange(pending, true, 'cache', earlier)).toEqual({
    status: 'reuse',
    reason: 'verified-saved-picture',
  });
  expect(decideRange(pending, false, 'cache', earlier)).toEqual({
    status: 'rebuild',
    reason: 'recipe-artifact-needed-for-key',
  });
  expect(decideRange(range, false, 'cache', earlier)).toEqual({
    status: 'reuse',
    reason: 'scheduled-earlier-range',
  });
  expect(decideRange(range, false, 'cache', new Map())).toEqual({
    status: 'lookup',
    key: 'one',
    cache: 'cache',
  });
  expect(earlier.get('one')?.status).toBe('rebuild');
});
it('counts only rebuilt frames and flags ranges strictly over the limit', async () => {
  const input = {
    ranges: [range, { ...range, endFrame: 13 }],
    pictureRangeLimit: 7,
  };
  const signal = new AbortController().signal;
  const cold = await inspectPictureRanges(input, undefined, false, signal);
  expect(cold.pictureFramesToBuild).toBe(15);
  expect(cold.pictureRanges.map((r) => r.timeoutRisk)).toEqual([
    undefined,
    'large-picture-range',
  ]);
  expect(
    (await inspectPictureRanges(input, undefined, true, signal))
      .pictureFramesToBuild,
  ).toBe(0);
  await expect(
    inspectPictureRanges(input, undefined, true, AbortSignal.abort()),
  ).rejects.toMatchObject({ name: 'AbortError' });
});
it('accounts for saved pictures and prevents writes on blocked deliveries', () => {
  const { delivery, peakScratchBytes, components } = estimateStorage({
    plan: { width: 320, height: 180, visualClips: [], audioClips: [] },
    timeline: {
      outputWidth: 320,
      outputHeight: 180,
      durationSeconds: 2,
      outputFrameCount: 60,
      encoder: {
        requested: 'software',
        selected: 'software',
        name: 'libx264',
        settings: {
          pixelFormat: 'yuv420p',
          rateControl: { mode: 'bitrate', bitrateKbps: 808 },
        },
      },
    },
    controls: { audioBitrateKbps: 192 },
    sourceCopies: 10,
    recipeOutputs: 20,
    audioReuse: { approvedBytes: 30 },
    pictureFramesToBuild: 4,
    splitPicture: false,
    cache: 'cache',
    savePicture: true,
  });
  expect(delivery).toBe(250000);
  expect(peakScratchBytes).toBe(500000 + 60 + 320 * 180 * 1.5 * 4);
  const stages = storageStages({
    components,
    delivery,
    savePicture: true,
    deliveryBlocked: true,
    scratchDirectory: 'scratch',
    recipeRoot: 'recipe',
    receipts: 'receipts',
    cache: 'cache',
    graphics: 'graphics',
    audioMix: undefined,
    layout: undefined,
    paths: ['out', 'report'],
  });
  expect(stages.every((stage) => !stage.writes)).toBe(true);
  expect(
    stages.find((stage) => stage.stage === 'saved-picture')?.lifecycle.success,
  ).toBe('retained');
  expect(stages.at(-1)?.lifecycle.failure).toBe('previous-delivery-preserved');
});
