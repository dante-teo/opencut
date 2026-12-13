import {
  keyframeProgress,
  timeDifferenceNumerator,
  validatePitchCurves,
} from '@opencut/shared';
import { z } from 'zod';
import { compareTimes, compareValidatedTimes, timeSchema } from './time.js';
import type { RationalTime } from './time.js';

const enabled = z.boolean().optional();
const effectId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/)
  .optional();
const unit = z.number().finite().min(0).max(1);
export const declipSettings = z.strictObject({
  sensitivity: unit.optional(),
  maxRepairMs: z.number().finite().min(0.1).max(10).optional(),
  thresholdDbfs: z.number().finite().min(-24).max(0).optional(),
});
export const roomEchoSettings = z
  .strictObject({
    strength: unit.optional(),
    minDelayMs: z.number().finite().min(10).max(1000).optional(),
    maxDelayMs: z.number().finite().min(10).max(1000).optional(),
  })
  .refine(
    (settings) => (settings.minDelayMs ?? 30) < (settings.maxDelayMs ?? 500),
    {
      path: ['maxDelayMs'],
      message: 'Maximum delay must exceed minimum delay.',
    },
  );
export const roomDiffuseSettings = z.strictObject({
  strength: unit.optional(),
});
export const denoiseSettings = z.strictObject({
  backend: z.literal('deepfilternet'),
  model: z.enum(['builtin', 'local']).optional(),
  strength: unit.optional(),
});
export const eqBandSchema = z.strictObject({
  type: z.literal('eq'),
  id: effectId,
  enabled,
  frequency: z.number().finite().min(20).max(20000),
  db: z.number().finite().min(-18).max(18),
  q: z.number().finite().min(0.1).max(30).optional(),
  shape: z.enum(['bell', 'low-shelf', 'high-shelf']).optional(),
});
export const toneSettings = z.strictObject({
  bands: z.array(eqBandSchema).min(1).max(12),
});
export const levelSettings = z.strictObject({
  targetLufs: z.number().finite().min(-40).max(-12).optional(),
  maxGainDb: z.number().finite().min(0).max(12).optional(),
  automation: z
    .array(
      z.strictObject({
        sample: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        db: z.number().finite().min(-12).max(12),
      }),
    )
    .min(1)
    .max(128)
    .refine(
      (keys) => keys.every((key, i) => !i || key.sample > keys[i - 1]!.sample),
      'Level key samples must increase strictly.',
    )
    .optional(),
});
const pitchTimeSchema = z.union([
  z.strictObject({
    sample: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  }),
  z.strictObject({
    seconds: z
      .number()
      .finite()
      .nonnegative()
      .refine(
        (value) => Number.isSafeInteger(Math.round(value * 48000)),
        'Time exceeds the processing clock.',
      ),
  }),
]);
export const pitchPointSchema = z.strictObject({
  id: z.string().min(1).max(128).regex(/\S/),
  enabled: z.boolean().optional(),
  at: pitchTimeSchema,
  value: z.number().finite(),
});
export const pitchCurveSchema = z.strictObject({
  id: z.string().min(1).max(128).regex(/\S/),
  enabled: z.boolean().optional(),
  anchor: z.enum(['source', 'timeline']),
  start: pitchTimeSchema,
  end: pitchTimeSchema,
  unit: z.enum(['midi', 'cents']),
  interpolation: z.enum(['hold', 'linear']),
  rampMs: z.number().finite().min(0).max(250).optional(),
  points: z.array(pitchPointSchema).max(4096),
});
const pitchFields = z.strictObject({
  curves: z.array(pitchCurveSchema).max(256).optional(),
  target: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('curves') }),
    z.strictObject({
      mode: z.literal('notes'),
      notes: z
        .array(z.number().int().min(0).max(127))
        .min(1)
        .max(128)
        .refine(
          (notes) => new Set(notes).size === notes.length,
          'Duplicate MIDI note.',
        ),
    }),
    z.strictObject({
      mode: z.literal('scale'),
      root: z.number().int().min(0).max(11),
      scale: z.enum(['major', 'minor', 'chromatic']),
    }),
  ]),
  tuningHz: z.number().finite().min(400).max(480).optional(),
  strength: unit.optional(),
  transitionMs: z.number().finite().min(0).max(500).optional(),
  preserveFormants: z.boolean().optional(),
  maxShiftCents: z.number().finite().min(1).max(600).optional(),
});
function checkPitchSettings(
  settings: z.infer<typeof pitchFields>,
  ctx: z.RefinementCtx,
) {
  if ((settings.target.mode === 'curves') !== (settings.curves !== undefined)) {
    ctx.addIssue({
      code: 'custom',
      path: ['curves'],
      message:
        'TARGET_CONFLICT: Supply curves exactly when target.mode is curves.',
    });
  }
  if (settings.curves)
    validatePitchCurves(settings.curves, (code, path, message) => {
      ctx.addIssue({ code: 'custom', path, message: `${code}: ${message}` });
    });
}
export const pitchSettings = pitchFields.superRefine(checkPitchSettings);
export const audioEffectSchema = z.discriminatedUnion('type', [
  z
    .strictObject({
      type: z.literal('pitch'),
      id: effectId,
      enabled,
      ...pitchFields.shape,
    })
    .superRefine(checkPitchSettings),
  z.strictObject({
    type: z.literal('tone'),
    id: effectId,
    enabled,
    ...toneSettings.shape,
  }),
  z.strictObject({
    type: z.literal('level'),
    id: effectId,
    enabled,
    ...levelSettings.shape,
  }),
  z.strictObject({
    type: z.literal('declip'),
    id: effectId,
    enabled,
    ...declipSettings.shape,
  }),
  z.strictObject({
    type: z.literal('denoise'),
    id: effectId,
    enabled,
    ...denoiseSettings.shape,
  }),
  z
    .strictObject({
      type: z.literal('echo-reduction'),
      id: effectId,
      enabled,
      ...roomEchoSettings.shape,
    })
    .refine(
      (settings) => (settings.minDelayMs ?? 30) < (settings.maxDelayMs ?? 500),
      {
        path: ['maxDelayMs'],
        message: 'Maximum delay must exceed minimum delay.',
      },
    ),
  z.strictObject({
    type: z.literal('dereverb'),
    id: effectId,
    enabled,
    ...roomDiffuseSettings.shape,
  }),
  eqBandSchema,
  z.strictObject({
    type: z.literal('compressor'),
    id: effectId,
    enabled,
    threshold: z.number().min(-50).max(-1),
    ratio: z.number().min(1).max(20),
    attackMs: z.number().min(0.01).max(2000).optional(),
    releaseMs: z.number().min(0.01).max(9000).optional(),
    makeupDb: z.number().min(0).max(24).optional(),
    detection: z.enum(['peak', 'rms']).optional(),
  }),
  z.strictObject({
    type: z.literal('limiter'),
    id: effectId,
    enabled,
    ceiling: z.number().min(-20).max(-1),
    attackMs: z.number().min(0.1).max(80).optional(),
    releaseMs: z.number().min(1).max(8000).optional(),
  }),
  z.strictObject({
    type: z.literal('de-esser'),
    id: effectId,
    enabled,
    amount: unit,
    frequency: unit.optional(),
    maximum: unit.optional(),
  }),
  z.strictObject({
    type: z.literal('noise-reduction'),
    id: effectId,
    enabled,
    reductionDb: z.number().min(0.01).max(40),
    floorDb: z.number().min(-80).max(-20).optional(),
    adaptive: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('delay'),
    id: effectId,
    enabled,
    timeMs: z.number().int().min(1).max(2000),
    mix: unit,
    repeats: z.number().int().min(1).max(5).optional(),
    feedback: unit.optional(),
  }),
  z.strictObject({
    type: z.literal('reverb'),
    id: effectId,
    enabled,
    mix: z.number().min(0).max(0.5),
    decayMs: z.number().int().min(100).max(4000).optional(),
  }),
]);
export type AudioEffect = z.infer<typeof audioEffectSchema>;
export const audioEffectsSchema = z.array(audioEffectSchema).max(12);
export const trackAudioShape = {
  volume: unit.optional(),
  muted: z.boolean().optional(),
};
const fadeSchema = z.strictObject({
  duration: timeSchema.refine(
    (value) => value.numerator > 0,
    'Fade duration must be positive.',
  ),
  from: unit.optional(),
  to: unit.optional(),
});
export const clipAudioShape = {
  ...trackAudioShape,
  fadeIn: fadeSchema.optional(),
  fadeOut: fadeSchema.optional(),
  effects: audioEffectsSchema.optional(),
  gainKeys: z
    .array(z.strictObject({ time: timeSchema, value: unit }))
    .min(1)
    .max(128)
    .refine(
      (keys) =>
        keys.every(
          (key, i) => i === 0 || compareTimes(keys[i - 1]!.time, key.time) < 0,
        ),
      'Volume key times must increase.',
    )
    .optional(),
};
export type GainKeys = NonNullable<z.infer<typeof clipAudioShape.gainKeys>>;
export function keyframeGain(keys: GainKeys, time: RationalTime): number {
  const i = keys.findIndex((key) => compareTimes(key.time, time) >= 0);
  return gainAtIndex(keys, time, i < 0 ? keys.length : i);
}

// Timeline compilation has already validated that these keys increase strictly.
export function validatedKeyframeGain(keys: GainKeys, time: RationalTime) {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareValidatedTimes(keys[mid]!.time, time) < 0) lo = mid + 1;
    else hi = mid;
  }
  return gainAtIndex(keys, time, lo);
}

function gainAtIndex(keys: GainKeys, time: RationalTime, i: number) {
  const right = keys[i];
  if (!right) return keys.at(-1)!.value;
  if (i === 0 || compareValidatedTimes(right.time, time) === 0)
    return right.value;
  const left = keys[i - 1]!;
  return linearFadeGain(
    left.value,
    right.value,
    keyframeProgress(time, left.time, right.time),
  );
}

export type AudioFade = z.infer<typeof fadeSchema>;
interface ClipFades {
  fadeIn?: AudioFade | undefined;
  fadeOut?: AudioFade | undefined;
}
export const audioFadeEdges = ['fadeIn', 'fadeOut'] as const;
export type AudioFadeEdge = (typeof audioFadeEdges)[number];
const timeSeconds = (time: RationalTime) => time.numerator / time.denominator;

export function resolveAudioFade(edge: AudioFadeEdge, fade: AudioFade) {
  return {
    duration: fade.duration,
    from: fade.from ?? (edge === 'fadeIn' ? 0 : 1),
    to: fade.to ?? (edge === 'fadeIn' ? 1 : 0),
  };
}

function linearFadeGain(from: number, to: number, progress: number): number {
  if (progress <= 0) return from;
  if (progress >= 1) return to;
  return from + (to - from) * progress;
}

export function audioFadeGain(
  fades: ClipFades,
  duration: RationalTime,
  offset: RationalTime,
): number {
  if (fades.fadeIn && compareTimes(offset, fades.fadeIn.duration) <= 0) {
    const { from, to, duration } = resolveAudioFade('fadeIn', fades.fadeIn);
    return linearFadeGain(
      from,
      to,
      timeSeconds(offset) / timeSeconds(duration),
    );
  }
  if (fades.fadeOut) {
    const {
      from,
      to,
      duration: release,
    } = resolveAudioFade('fadeOut', fades.fadeOut);
    // The query and duration may both be representable while their difference
    // is too precise for the persisted rational format. Keep it in bigint
    // until converting the final interpolation ratio.
    const remaining = timeDifferenceNumerator(duration, offset);
    const scale = BigInt(duration.denominator) * BigInt(offset.denominator);
    const progress =
      Number(remaining * BigInt(release.denominator)) /
      Number(scale * BigInt(release.numerator));
    return linearFadeGain(to, from, progress);
  }
  return 1;
}

export function baseAudioGain(clip: {
  volume: number;
  muted: boolean;
  trackVolume?: number | undefined;
  trackMuted?: boolean | undefined;
  audioPresence: 'present' | 'absent' | 'unknown';
}): number {
  return clip.muted || clip.trackMuted || clip.audioPresence === 'absent'
    ? 0
    : clip.volume * (clip.trackVolume ?? 1);
}
