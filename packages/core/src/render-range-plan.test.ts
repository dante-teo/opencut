import { expect, it } from 'vitest';
import {
  comparePicturePlans,
  pictureReuseSummary,
} from './render-range-plan.js';

it('distinguishes verified reuse, repeated work and consecutive misses', () => {
  expect(pictureReuseSummary([]).verifiedPercent).toBeNull();
  expect(
    pictureReuseSummary([
      {
        startFrame: 0,
        endFrame: 60,
        status: 'reuse',
        reason: 'verified-cache-entry',
      },
      { startFrame: 60, endFrame: 70, status: 'rebuild', reason: 'missing' },
      { startFrame: 70, endFrame: 80, status: 'rebuild', reason: 'missing' },
      { startFrame: 80, endFrame: 90, status: 'rebuild', reason: 'invalid' },
      {
        startFrame: 90,
        endFrame: 100,
        status: 'reuse',
        reason: 'scheduled-earlier-range',
      },
    ]),
  ).toEqual({
    totalFrames: 100,
    verifiedPercent: 60,
    verifiedFrames: 60,
    scheduledFrames: 10,
    rebuildFrames: 30,
    rebuildRanges: [
      { startFrame: 60, endFrame: 80, reason: 'missing' },
      { startFrame: 80, endFrame: 90, reason: 'invalid' },
    ],
  });
});

it('reports the first applicable reason per layer and retains both replacement IDs', () => {
  const composition = { frameRate: { numerator: 30, denominator: 1 } };
  const range = { startFrame: 0, endFrame: 10 };
  const keys = { settingsKey: 'settings', compositionKey: 'scene' };
  const layer = { kind: 'text' as const, sourceKey: 'a', layerKey: 'b' };
  const layers = ['title', 'caption', 'credit', 'end'].map((clipId) => ({
    ...layer,
    clipId,
  }));
  const previous = {
    composition,
    pictureRanges: [{ ...range, dependencies: { ...keys, layers } }],
  };
  const changed = { ...layer, layerKey: 'edited' };
  expect(
    comparePicturePlans(previous, {
      composition,
      pictureRanges: [
        {
          ...range,
          status: 'rebuild',
          reason: 'missing',
          dependencies: {
            ...keys,
            layers: [
              { ...changed, clipId: 'intro', sourceKey: 'new' },
              {
                ...changed,
                clipId: 'caption',
                sourceKey: 'new',
                fontKey: 'bold',
              },
              { ...changed, clipId: 'credit', fontKey: 'bold' },
              { ...changed, clipId: 'end' },
            ],
          },
        },
      ],
    }),
  ).toEqual([
    {
      ...range,
      changes: ['layer-stack', 'source', 'font', 'layer-samples'],
      clipIds: ['title', 'intro', 'caption', 'credit', 'end'],
    },
  ]);
});
