import { audioRoles, deliveryPresets, dialoguePresets } from '@opencut/shared';
import { z } from 'zod';

const amount = z.number().min(0).max(1);
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);
const curve = z
  .array(
    z.strictObject({
      sample: z.int().min(0).max(28_800_000),
      db: z.number().min(-60).max(24),
    }),
  )
  .max(12000)
  .refine(
    (keys) =>
      keys.every((key, i) => i === 0 || key.sample > keys[i - 1]!.sample),
    'Mix automation samples must strictly increase.',
  );

export const professionalMixSchema = z.strictObject({
  preset: z.enum(dialoguePresets),
  enabled: z.boolean().optional(),
  cleanup: amount.optional(),
  warmth: amount.optional(),
  clarity: amount.optional(),
  consistency: amount.optional(),
  dialogueLufs: z.number().min(-40).max(-10).optional(),
  highPassHz: z.number().min(0).max(250).optional(),
  eq: z
    .array(
      z.strictObject({
        frequency: z.number().min(40).max(16000),
        q: z.number().min(0.2).max(12),
        db: z.number().min(-18).max(18),
      }),
    )
    .max(8)
    .optional(),
  deEsser: amount.optional(),
  compressor: z
    .strictObject({
      thresholdDb: z.number().min(-50).max(0),
      ratio: z.number().min(1).max(8),
      attackMs: z.number().min(1).max(200),
      releaseMs: z.number().min(5).max(2000),
    })
    .optional(),
  ai: z.literal('deepfilternet').optional(),
  dereverb: amount.optional(),
  matching: z.strictObject({ amount, referenceClip: id.optional() }).optional(),
  crossfadeMs: z.number().min(0).max(250).optional(),
  ducking: z
    .strictObject({
      depthDb: z.number().min(0).max(36).optional(),
      attackMs: z.number().min(20).max(2000).optional(),
      holdMs: z.number().min(0).max(5000).optional(),
      releaseMs: z.number().min(50).max(5000).optional(),
    })
    .optional(),
  delivery: z
    .strictObject({
      preset: z.enum(deliveryPresets),
      integratedLufs: z.number().min(-40).max(-8).optional(),
      truePeakDbtp: z.number().min(-8).max(-0.1).optional(),
      loudnessRange: z.number().min(1).max(50).optional(),
    })
    .optional(),
  automation: z
    .strictObject({
      dialogue: z.record(id, curve).optional(),
      music: curve.optional(),
    })
    .optional(),
});

export const audioRoleSchema = z.enum(audioRoles);
export const routeGain = z.number().min(-96).max(24);
const sample = z.int().nonnegative();
export const gainAutomation = z
  .array(z.strictObject({ sample, db: routeGain }))
  .max(4096)
  .superRefine((keys, context) => {
    keys.forEach((key, index) => {
      if (index && key.sample <= keys[index - 1]!.sample)
        context.addIssue({
          code: 'custom',
          path: [index, 'sample'],
          message:
            'INVALID_AUTOMATION: Timeline samples must increase strictly.',
        });
    });
  })
  .optional();
export const stemFader = z.strictObject({
  id,
  gainDb: routeGain.optional(),
  pan: z.number().min(-1).max(1).optional(),
  automation: gainAutomation,
  mute: z.boolean().optional(),
  solo: z.boolean().optional(),
});
export const remixSelection = {
  stemIds: z
    .array(id)
    .min(1)
    .refine((ids) => new Set(ids).size === ids.length, 'Duplicate remix stem.')
    .optional(),
  audition: z.enum(['dry', 'processed']).optional(),
};
export const videoMixEditSchema = z
  .strictObject({
    mix: professionalMixSchema.nullable().optional(),
    roles: z.record(id, audioRoleSchema).optional(),
    stems: z
      .record(
        id,
        z
          .strictObject({
            manifestId: z.string().regex(/^[a-f0-9]{64}$/),
            controls: z
              .array(stemFader)
              .refine(
                (items) =>
                  new Set(items.map((item) => item.id)).size === items.length,
                'Duplicate stem control.',
              )
              .optional(),
            autoMix: z.boolean().optional(),
            ...remixSelection,
          })
          .refine(
            (item) => !item.audition || item.stemIds,
            'Choose stems to audition.',
          ),
      )
      .optional(),
  })
  .refine(
    (edit) =>
      edit.mix !== undefined || Object.keys(edit.stems ?? {}).length > 0,
    'Specify mix or stem settings.',
  );
