import { z } from 'zod';

const count = z.int().nonnegative();
const positiveCount = z.int().positive();
const verdict = z.enum(['passed', 'failed']);
const qualityCheck = z.enum(['passed', 'not-evaluated']);
const reconstructionPixels = { temporalPixels: count, spatialPixels: count };

const target = z.strictObject({
  assetId: z.string(),
  shotId: z.string(),
  trackId: z.string(),
});

const sourceInterval = z.strictObject({
  startFrame: count,
  endFrame: positiveCount,
  startSeconds: z.number().nonnegative(),
  endSeconds: z.number().positive(),
});

const outcome = z.strictObject({
  effectId: z.string(),
  target,
  parameter: z.string(),
  status: z.enum([
    'applied',
    'attenuated',
    'bypassed',
    'unsupported',
    'failed',
  ]),
  reason: z.string().nullable(),
  requested: z.tuple([z.number(), z.number()]),
  effective: z.tuple([z.number(), z.number()]),
  measurement: z
    .strictObject({
      metric: z.enum([
        'head-silhouette-area-reduction-percent',
        'mean-cheek-width-reduction-percent',
        'mean-arm-chain-extension-percent',
        'mean-hip-to-ankle-extension-percent',
      ]),
      min: z.number(),
      max: z.number(),
      samples: positiveCount,
    })
    .optional(),
  frames: count,
  activeRange: z
    .strictObject({
      start: z.number().nonnegative(),
      end: z.number().positive(),
    })
    .optional(),
  intervals: z.array(sourceInterval),
});
export const beautyReportSchema = z.strictObject({
  version: z.literal(1),
  profile: z.literal('cpu-beauty-v1'),
  analysisRef: z.string(),
  status: z.enum(['completed', 'completed-with-limitations']),
  intervals: z.array(outcome),
  visibleResult: z
    .strictObject({
      profile: z.literal('cpu-beauty-visible-v2'),
      status: verdict,
      controls: z.array(
        z.strictObject({
          effectId: z.string(),
          parameter: z.string(),
          status: verdict,
          frames: positiveCount,
          visibleFrames: count,
          missingFrames: count,
          activeSeconds: z.number().positive(),
          visibleSeconds: z.number().nonnegative(),
          longestBelowFloorSeconds: z.number().nonnegative(),
          firstBelowFloorFrame: count.nullable(),
        }),
      ),
      unavailableControls: z.array(
        z.strictObject({ effectId: z.string(), parameter: z.string() }),
      ),
    })
    .optional(),
  reconstruction: z
    .array(
      z.strictObject({
        effectId: z.string(),
        target,
        intervals: z.array(sourceInterval),
        ...reconstructionPixels,
        sample: z.strictObject({
          frame: count,
          seconds: z.number().nonnegative(),
          box: z.tuple([count, count, positiveCount, positiveCount]),
          ...reconstructionPixels,
        }),
      }),
    )
    .optional(),
  metrics: z.strictObject({
    ...reconstructionPixels,
    changedPixels: count,
    changedFrames: count,
  }),
  quality: z.strictObject({
    geometryBounds: qualityCheck,
    sourceTiming: qualityCheck,
    visualAcceptance: z.literal('not-evaluated'),
  }),
  frames: positiveCount,
  resources: z.strictObject({
    seconds: z.number().nonnegative(),
    peakWorkerBytes: count,
    bytes: positiveCount,
  }),
});
export type BeautyRenderReport = z.output<typeof beautyReportSchema>;
