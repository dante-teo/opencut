import { z } from 'zod';
import { editPitchCurves } from '@opencut/shared';
import { resolveDeclip } from '@opencut/media';
import {
  audioEffectSchema,
  pitchSettings,
  toneSettings,
  levelSettings,
  declipSettings,
  roomEchoSettings,
  roomDiffuseSettings,
  denoiseSettings,
  type AudioEffect,
} from './audio.js';

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const sample = z.int().nonnegative();
export const audioScopeSchema = z
  .strictObject({
    kind: z.enum(['clip', 'stem', 'bus', 'mix']),
    id: id.optional(),
    startSample: sample.optional(),
    endSample: sample.optional(),
  })
  .superRefine((scope, context) => {
    if ((scope.kind === 'mix') !== (scope.id === undefined))
      context.addIssue({
        code: 'custom',
        path: ['id'],
        message: 'Specify an ID only for clip, stem or bus scopes.',
      });
    if (
      scope.endSample !== undefined &&
      scope.endSample <= (scope.startSample ?? 0)
    )
      context.addIssue({
        code: 'custom',
        path: ['endSample'],
        message: 'End must follow start.',
      });
  });
const stageBase = {
  id,
  enabled: z.boolean().optional(),
  scope: z.strictObject({ kind: z.literal('clip'), id }),
};
const stemGain = z.number().min(-96).max(24).optional();
const processingScope = z.strictObject({ kind: z.enum(['clip', 'stem']), id });
const routeGain = z.number().min(-96).max(24);
const vocalRouteSchema = z.strictObject({
  id,
  enabled: z.boolean().optional(),
  input: z.strictObject({ kind: z.enum(['clip', 'stem', 'track']), id }),
  role: z.enum(['vocal', 'accompaniment']),
  offsetSamples: z.int().optional(),
  gainDb: routeGain.optional(),
  automation: z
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
    .optional(),
  pan: z.number().min(-1).max(1).optional(),
  effects: z
    .array(
      audioEffectSchema.refine(
        (effect) =>
          ![
            'pitch',
            'echo-reduction',
            'dereverb',
            'denoise',
            'declip',
            'tone',
            'level',
          ].includes(effect.type),
        'Use dedicated processing stages before vocal routing.',
      ),
    )
    .max(12)
    .optional(),
  busId: id.optional(),
  send: z
    .strictObject({ busId: id, gainDb: z.number().min(-96).max(0) })
    .optional(),
});
export const vocalMixSettings = z.strictObject({
  routes: z.array(vocalRouteSchema).min(2).max(256),
  headroomDb: z.number().min(0).max(12).optional(),
  ducking: z
    .strictObject({
      depthDb: z.number().min(0).max(36).optional(),
      attackMs: z.number().min(20).max(2000).optional(),
      holdMs: z.number().min(0).max(5000).optional(),
      releaseMs: z.number().min(50).max(5000).optional(),
    })
    .optional(),
});
export const masterSettings = z
  .strictObject({
    integratedLufs: z.number().min(-40).max(-8),
    truePeakDbtp: z.number().min(-8).max(-0.1),
    toleranceLu: z.number().min(0.1).max(2).optional(),
    maxGainDb: z.number().min(0).max(24).optional(),
    maxReductionDb: z.number().min(0).max(12).optional(),
    maxLraLossLu: z.number().min(0).max(10).optional(),
    resolved: z
      .strictObject({
        gainDb: z.number().min(-24).max(24),
        limiterCeilingDbtp: z.number().min(-20).max(-0.1),
        premasterSha256: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .optional(),
  })
  .refine(
    (s) =>
      !s.resolved ||
      (Math.abs(s.resolved.gainDb) <= (s.maxGainDb ?? 12) &&
        s.resolved.limiterCeilingDbtp <= s.truePeakDbtp),
    'Resolved master exceeds the gain or ceiling constraint.',
  );
export function effectiveMaster(settings: z.infer<typeof masterSettings>) {
  return {
    ...settings,
    toleranceLu: settings.toleranceLu ?? 0.5,
    maxGainDb: settings.maxGainDb ?? 12,
    maxReductionDb: settings.maxReductionDb ?? 3,
    maxLraLossLu: settings.maxLraLossLu ?? 2,
  };
}
export const audioStageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...stageBase,
    scope: z.strictObject({ kind: z.literal('mix'), id: z.never().optional() }),
    type: z.literal('master'),
    settings: masterSettings,
  }),
  z.strictObject({
    ...stageBase,
    scope: z.strictObject({ kind: z.literal('mix'), id: z.never().optional() }),
    type: z.literal('vocal-mix'),
    settings: vocalMixSettings,
  }),
  z.strictObject({
    ...stageBase,
    scope: processingScope,
    type: z.literal('pitch'),
    settings: pitchSettings,
  }),
  z.strictObject({
    ...stageBase,
    scope: processingScope,
    type: z.literal('tone'),
    settings: toneSettings,
  }),
  z.strictObject({
    ...stageBase,
    scope: processingScope,
    type: z.literal('level'),
    settings: levelSettings,
  }),
  z.strictObject({
    ...stageBase,
    scope: z.strictObject({ kind: z.enum(['clip', 'stem']), id }),
    type: z.literal('declip'),
    settings: declipSettings,
  }),
  z.strictObject({
    ...stageBase,
    type: z.literal('stems'),
    settings: z.strictObject({
      manifest: z
        .string()
        .min(1)
        .refine((value) => value.trim().length > 0 && !value.includes('\0')),
      manifestId: z.string().regex(/^[a-f0-9]{64}$/),
      mode: z.enum(['both', 'voice', 'accompaniment']).optional(),
      voiceGainDb: stemGain,
      accompanimentGainDb: stemGain,
    }),
  }),
  z.strictObject({
    ...stageBase,
    scope: z.strictObject({ kind: z.enum(['clip', 'stem']), id }),
    type: z.literal('denoise'),
    settings: denoiseSettings,
  }),
  z.strictObject({
    ...stageBase,
    scope: z.strictObject({ kind: z.enum(['clip', 'stem']), id }),
    type: z.literal('effect'),
    settings: audioEffectSchema.refine(
      (effect) =>
        effect.id === undefined &&
        effect.enabled === undefined &&
        effect.type !== 'echo-reduction' &&
        effect.type !== 'dereverb' &&
        effect.type !== 'denoise' &&
        effect.type !== 'declip' &&
        effect.type !== 'tone' &&
        effect.type !== 'level' &&
        effect.type !== 'pitch',
      'Use dedicated restoration stages and put id and enabled on the stage.',
    ),
  }),
  z.strictObject({
    ...stageBase,
    scope: processingScope,
    type: z.literal('echo-reduction'),
    settings: roomEchoSettings,
  }),
  z.strictObject({
    ...stageBase,
    scope: processingScope,
    type: z.literal('dereverb'),
    settings: roomDiffuseSettings,
  }),
]);
export const audioStagesSchema = z
  .array(audioStageSchema)
  .max(256)
  .superRefine((stages, context) => {
    const ids = new Set<string>();
    let activeMix = false;
    if (
      stages.some(
        (stage, index) =>
          stage.type === 'master' && index !== stages.length - 1,
      )
    )
      context.addIssue({
        code: 'custom',
        message:
          'DUPLICATE_MASTER: Only one master is allowed and it must be last.',
      });
    stages.forEach((stage, index) => {
      if (stage.type === 'vocal-mix' && stage.enabled !== false) {
        if (activeMix)
          context.addIssue({
            code: 'custom',
            path: [index],
            message: 'DUPLICATE_ROUTE: Only one vocal mix may be active.',
          });
        activeMix = true;
      }
      if (ids.has(stage.id))
        context.addIssue({
          code: 'custom',
          path: [index, 'id'],
          message: 'Duplicate stage ID.',
        });
      ids.add(stage.id);
    });
  });
export const audioProcessingSchema = z.strictObject({
  version: z.literal(1),
  stages: audioStagesSchema,
});
export type AudioProcessing = z.infer<typeof audioProcessingSchema>;
export type AudioStage = z.infer<typeof audioStageSchema>;
export type AudioScope = z.infer<typeof audioScopeSchema>;
export const defaultAudioLimits = {
  maxTimeMs: 600000,
  maxTempBytes: 2147483648,
  maxMemoryBytes: 1073741824,
  maxThreads: 1,
} as const;
const positive = z.int().positive();
export const audioLimitsSchema = z
  .strictObject({
    maxTimeMs: positive,
    maxTempBytes: positive,
    maxMemoryBytes: positive,
    maxThreads: positive,
  })
  .partial();
export const revisionDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const audioRequestSchema = z.strictObject({
  version: z.literal(1),
  scope: audioScopeSchema.optional(),
  limits: audioLimitsSchema.optional(),
  expectedRevisionId: revisionDigestSchema.optional(),
});
export const audioRevisionSchema = z.strictObject({
  version: z.literal(1),
  expectedRevisionId: revisionDigestSchema,
  stages: audioStagesSchema,
  dryRun: z.boolean().optional(),
  limits: audioLimitsSchema.optional(),
});
export const curveRevisionSchema = audioRevisionSchema
  .omit({ stages: true })
  .extend({
    stageId: id,
    curveEdits: z
      .array(
        z.strictObject({
          action: z.enum(['add', 'replace', 'remove', 'enable']),
          curveId: z.string().min(1).max(128).regex(/\S/),
          pointId: z.string().min(1).max(128).regex(/\S/).optional(),
          value: z.unknown().optional(),
        }),
      )
      .min(1)
      .max(4096),
  });
export function revisePitchCurves(
  stages: readonly AudioStage[],
  request: z.infer<typeof curveRevisionSchema>,
  fail: (code: string, path: string, message: string) => never,
) {
  const index = stages.findIndex((stage) => stage.id === request.stageId);
  const stage = stages[index];
  if (!stage) return fail('UNKNOWN_ID', 'stageId', 'Unknown pitch stage.');
  if (stage.type !== 'pitch' || stage.settings.target.mode !== 'curves')
    return fail(
      'TARGET_CONFLICT',
      'stageId',
      'Choose a pitch stage with a curves target.',
    );
  const curves = editPitchCurves(
    stage.settings.curves ?? [],
    request.curveEdits,
    fail,
  );
  const next = stages.slice();
  next[index] = { ...stage, settings: { ...stage.settings, curves } };
  return audioStagesSchema.parse(next);
}
export const audioPatchSchema = z.strictObject({
  operations: z.tuple([
    z.strictObject({
      operation: z.literal('audio-processing'),
      expectedRevisionId: revisionDigestSchema,
      stages: audioStagesSchema,
    }),
  ]),
});

export const masterRequestSchema = audioRequestSchema.extend({
  scope: z
    .strictObject({
      kind: z.literal('mix'),
      id: z.never().optional(),
      startSample: z.never().optional(),
      endSample: z.never().optional(),
    })
    .optional(),
  settings: masterSettings,
  audioRate: z.union([z.literal(44100), z.literal(48000)]).default(48000),
  audioChannels: z.union([z.literal(1), z.literal(2)]).default(2),
  audioBitrateKbps: z.int().min(32).max(320).default(192),
});
export const pitchRequestSchema = audioRequestSchema.extend({
  scope: audioScopeSchema.refine(
    (scope) => scope.kind === 'clip' || scope.kind === 'stem',
    'Choose a clip or voice stem.',
  ),
  tuningHz: z.number().min(400).max(480).default(440),
  hopMs: z.int().min(5).max(50).default(10),
});
export const enhancementRequestSchema = audioRequestSchema.extend({
  scope: audioScopeSchema.refine(
    (scope) => scope.kind === 'clip' || scope.kind === 'stem',
    'Choose a clip or stem.',
  ),
  strength: z.number().min(0).max(1).optional(),
  isolation: z
    .strictObject({
      domain: z.enum(['speech', 'singing']),
      backend: z.enum(['bandit-v2', 'htdemucs']),
    })
    .optional(),
  allowedStages: z
    .array(
      z.enum([
        'declip',
        'echo-reduction',
        'dereverb',
        'denoise',
        'stems',
        'tone',
        'level',
      ]),
    )
    .max(7)
    .refine(
      (items) => new Set(items).size === items.length,
      'Duplicate stage type.',
    )
    .optional(),
});
export const clippingRequestSchema = audioRequestSchema.extend({
  settings: declipSettings.optional(),
});
export const roomRequestSchema = audioRequestSchema.extend({
  echo: roomEchoSettings.optional(),
  dereverb: roomDiffuseSettings.optional(),
});
export const roomRenderRequestSchema = audioRequestSchema.extend({
  audition: z.enum(['dry', 'processed']).optional(),
  bypassStageIds: z.array(id).max(256).optional(),
});

export function resolveAudioStage(stage: AudioStage) {
  if (stage.type === 'master')
    return {
      ...stage,
      enabled: stage.enabled ?? true,
      settings: effectiveMaster(stage.settings),
    };
  if (stage.type === 'vocal-mix') {
    const { routes, ducking, headroomDb } = stage.settings;
    return {
      ...stage,
      enabled: stage.enabled ?? true,
      settings: {
        routes: routes.map((route) => ({
          ...route,
          enabled: route.enabled ?? true,
          offsetSamples: route.offsetSamples ?? 0,
          gainDb: route.gainDb ?? 0,
          automation: route.automation ?? [],
          pan: route.pan ?? 0,
          effects: route.effects ?? [],
        })),
        headroomDb: headroomDb ?? 3,
        ...(ducking && {
          ducking: {
            depthDb: ducking.depthDb ?? 6,
            attackMs: ducking.attackMs ?? 80,
            holdMs: ducking.holdMs ?? 200,
            releaseMs: ducking.releaseMs ?? 400,
          },
        }),
      },
    };
  }
  if (stage.type === 'declip')
    return {
      ...stage,
      enabled: stage.enabled ?? true,
      settings: resolveDeclip(stage.settings),
    };
  if (stage.type === 'stems')
    return {
      ...stage,
      enabled: stage.enabled ?? true,
      settings: {
        ...stage.settings,
        mode: stage.settings.mode ?? 'both',
        voiceGainDb: stage.settings.voiceGainDb ?? 0,
        accompanimentGainDb: stage.settings.accompanimentGainDb ?? 0,
      },
    };
  if (stage.type === 'echo-reduction')
    return {
      ...stage,
      enabled: stage.enabled ?? true,
      settings: {
        strength: stage.settings.strength ?? 0.4,
        minDelayMs: stage.settings.minDelayMs ?? 30,
        maxDelayMs: stage.settings.maxDelayMs ?? 500,
      },
    };
  if (stage.type === 'dereverb')
    return {
      ...stage,
      enabled: stage.enabled ?? true,
      settings: { strength: stage.settings.strength ?? 0.3 },
    };
  if (stage.type === 'denoise')
    return {
      ...stage,
      enabled: stage.enabled ?? true,
      settings: {
        backend: stage.settings.backend,
        model: stage.settings.model ?? 'builtin',
        strength: stage.settings.strength ?? 0.35,
      },
    };
  if (stage.type === 'tone')
    return {
      ...stage,
      enabled: stage.enabled ?? true,
      settings: {
        bands: stage.settings.bands.map((band) => ({
          ...band,
          shape: band.shape ?? 'bell',
          q: band.q ?? 1,
          enabled: band.enabled ?? true,
        })),
      },
    };
  if (stage.type === 'level')
    return {
      ...stage,
      enabled: stage.enabled ?? true,
      settings: {
        ...stage.settings,
        targetLufs: stage.settings.targetLufs ?? -23,
        maxGainDb: stage.settings.maxGainDb ?? 6,
      },
    };
  if (stage.type === 'pitch')
    return {
      ...stage,
      enabled: stage.enabled ?? true,
      settings: {
        target: stage.settings.target,
        ...(stage.settings.curves !== undefined && {
          curves: stage.settings.curves,
        }),
        tuningHz: stage.settings.tuningHz ?? 440,
        strength: stage.settings.strength ?? 0.6,
        transitionMs: stage.settings.transitionMs ?? 80,
        preserveFormants: stage.settings.preserveFormants ?? true,
        maxShiftCents: stage.settings.maxShiftCents ?? 200,
      },
    };
  const effect = stage.settings;
  const defaults: Record<string, unknown> = {};
  switch (effect.type) {
    case 'eq':
      Object.assign(defaults, { shape: 'bell', q: 1 });
      break;
    case 'compressor':
      Object.assign(defaults, {
        attackMs: 5,
        releaseMs: 100,
        makeupDb: 0,
        detection: 'rms',
      });
      break;
    case 'limiter':
      Object.assign(defaults, { attackMs: 5, releaseMs: 50 });
      break;
    case 'de-esser':
      Object.assign(defaults, { maximum: 0.5, frequency: 0.5 });
      break;
    case 'noise-reduction':
      Object.assign(defaults, { floorDb: -50, adaptive: true });
      break;
    case 'delay':
      Object.assign(defaults, { repeats: 1, feedback: 0.5 });
      break;
  }
  return {
    ...stage,
    enabled: stage.enabled ?? true,
    settings: { ...defaults, ...effect },
  };
}

export function appendAudioStages<
  T extends { id?: string | undefined; effects?: AudioEffect[] | undefined },
>(clip: T, processing: AudioProcessing | undefined): T {
  if (!processing) return clip;
  const additions = processing.stages.filter(
    (
      stage,
    ): stage is Exclude<
      AudioStage,
      { type: 'stems' | 'vocal-mix' | 'master' }
    > =>
      stage.type !== 'stems' &&
      stage.type !== 'master' &&
      stage.type !== 'vocal-mix' &&
      stage.scope.kind === 'clip' &&
      stage.enabled !== false &&
      stage.scope.id === clip.id,
  );
  if (!additions.length) return clip;
  const effects = [
    ...(clip.effects ?? []),
    ...additions.map((stage): AudioEffect => {
      if (stage.type === 'pitch')
        return { ...stage.settings, type: 'pitch', id: stage.id };
      if (stage.type === 'tone')
        return { ...stage.settings, type: 'tone', id: stage.id };
      if (stage.type === 'level')
        return { ...stage.settings, type: 'level', id: stage.id };
      if (stage.type === 'declip')
        return { ...stage.settings, type: 'declip', id: stage.id };
      if (stage.type === 'echo-reduction')
        return { ...stage.settings, type: 'echo-reduction', id: stage.id };
      if (stage.type === 'dereverb')
        return { ...stage.settings, type: 'dereverb', id: stage.id };
      if (stage.type === 'denoise')
        return { ...stage.settings, type: 'denoise', id: stage.id };
      return { ...stage.settings, id: stage.id };
    }),
  ];
  if (effects.length > 12)
    throw new Error(`Clip '${clip.id}' exceeds the 12-effect limit.`);
  return { ...clip, effects };
}
