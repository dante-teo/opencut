export type RecommendationFinding = {
  id: string;
  category: string;
  evidence: string;
  confidence: number;
  suggestion: string;
  metrics: readonly { name: string; value: number | null }[];
};

export type RecommendationStep = {
  stageId: string;
  findingIds: string[];
  reason: string;
  expectedBenefit: string;
  risks: string[];
  estimatedTimeMs: number;
  estimatedTempBytes: number;
};

type Stage = {
  id: string;
  type: string;
  enabled?: boolean | undefined;
  scope: { kind: string; id?: string | undefined };
  settings: unknown;
};
type Intent = 'restore-speech' | 'produce-vocal' | 'deliver' | 'balanced';
export type PlanningOptions = {
  intent: Intent;
  categories?: readonly string[] | undefined;
  lockedStageIds: readonly string[];
  allowedStages?: readonly string[] | undefined;
  allowedBackends?: readonly string[] | undefined;
  priorities: readonly { metric: string; weight: number }[];
  delivery?: { integratedLufs: number; truePeakDbtp: number } | undefined;
  pitchTarget?: unknown;
};

export function denoiseLayoutIssue(
  stream:
    | {
        channels?: number | null | undefined;
        channelLayout?: string | null | undefined;
      }
    | null
    | undefined,
) {
  if (
    stream?.channels !== 1 ||
    (stream.channelLayout && stream.channelLayout !== 'mono')
  )
    return 'UNSUPPORTED_LAYOUT: DeepFilterNet requires one verified mono source clip.';
  return undefined;
}

export function planRecommendation(
  options: PlanningOptions,
  stages: readonly Stage[],
  findings: readonly RecommendationFinding[],
  scope: { kind: string; id?: string | undefined },
  samples: number,
  limits: { maxTimeMs: number; maxTempBytes: number; maxMemoryBytes: number },
  backendFor: (type: string) => {
    id: string;
    available: boolean;
    reason?: string | undefined;
  },
  fail: (code: string, path: string, message: string) => never,
) {
  const skipped: { type: string; reason: string; findingIds: string[] }[] = [];
  const candidates: {
    stage: Stage;
    step: RecommendationStep;
    weight: number;
    backend: string;
  }[] = [];
  const ids = new Set(stages.map((stage) => stage.id));
  const locked = new Set(options.lockedStageIds);
  for (const id of locked) {
    if (!ids.has(id))
      fail('UNKNOWN_ID', 'lockedStageIds', `Unknown stage ${id}.`);
  }
  if (options.intent === 'deliver' && scope.kind !== 'mix')
    fail('CONSTRAINT_CONFLICT', 'scope', 'Delivery requires mix scope.');
  if (options.intent === 'deliver' && !options.delivery)
    fail(
      'CONSTRAINT_CONFLICT',
      'delivery',
      'Specify both delivery targets for delivery-only planning.',
    );
  if (
    options.intent === 'deliver' &&
    options.categories &&
    !options.categories.includes('delivery')
  )
    fail(
      'CONSTRAINT_CONFLICT',
      'categories',
      'Delivery-only planning requires delivery analysis.',
    );
  const sameScope = (stage: Stage) =>
    stage.scope.kind === scope.kind && stage.scope.id === scope.id;
  const master = stages.find((stage) => stage.type === 'master');
  const mix = stages.find(
    (stage) => stage.type === 'vocal-mix' && stage.enabled !== false,
  );
  const delivery = options.delivery;
  if (delivery && scope.kind !== 'mix')
    fail(
      'CONSTRAINT_CONFLICT',
      'delivery',
      'Delivery goals require the full mix.',
    );
  if (master && delivery) {
    const settings = master.settings as NonNullable<
      PlanningOptions['delivery']
    >;
    if (
      master.enabled === false ||
      (locked.has(master.id) &&
        (settings.integratedLufs !== delivery.integratedLufs ||
          settings.truePeakDbtp !== delivery.truePeakDbtp))
    )
      fail(
        'CONSTRAINT_CONFLICT',
        'delivery',
        'The delivery goal conflicts with a bypassed or locked master.',
      );
  }
  const relevant = (category: string) =>
    findings.filter(
      (f) =>
        f.category === category &&
        f.evidence === 'inferred' &&
        f.confidence >= 0.45,
    );
  function consider(
    type: string,
    evidence: RecommendationFinding[],
    settings: unknown,
    benefit: string,
    risk: string,
    existing?: Stage,
    blocked?: string,
  ) {
    if (!evidence.length) return;
    const findingIds = evidence.map((item) => item.id);
    const skip = (reason: string) => skipped.push({ type, reason, findingIds });
    if (blocked) return skip(blocked);
    if (existing && locked.has(existing.id))
      return skip(`Stage ${existing.id} is locked.`);
    if (existing?.enabled === false)
      return skip(`Stage ${existing.id} is bypassed.`);
    if (
      !existing &&
      stages.some((stage) => stage.type === type && sameScope(stage))
    )
      return skip('Preserve the existing stage and its bypass choice.');
    if (
      type !== 'master' &&
      master?.enabled !== false &&
      master &&
      (master.settings as { resolved?: unknown }).resolved
    )
      return skip('Upstream changes would invalidate the resolved master.');
    const mandatory = type === 'master' && options.intent === 'deliver';
    if (options.allowedStages && !options.allowedStages.includes(type)) {
      if (mandatory)
        fail(
          'CONSTRAINT_CONFLICT',
          'allowedStages',
          'Delivery requires a master change excluded by allowedStages.',
        );
      return skip('Excluded by allowedStages.');
    }
    const backend = backendFor(type);
    if (
      options.allowedBackends &&
      !options.allowedBackends.includes(backend.id)
    ) {
      if (mandatory)
        fail(
          'CONSTRAINT_CONFLICT',
          'allowedBackends',
          `Delivery requires excluded backend ${backend.id}.`,
        );
      return skip(`Backend ${backend.id} excluded by allowedBackends.`);
    }
    if (!backend.available) {
      const reason = `${backend.id}: ${backend.reason ?? 'Backend unavailable.'}`;
      if (mandatory) fail('UNAVAILABLE', 'backends', reason);
      return skip(`UNAVAILABLE ${reason}`);
    }
    if (type === 'denoise' && samples > 28800000)
      return skip('DeepFilterNet supports up to 600 seconds per clip.');
    if (type === 'denoise' && samples * 32 + 67108864 > limits.maxMemoryBytes)
      return skip('DeepFilterNet working buffers exceed maxMemoryBytes.');
    if (samples * 16 > limits.maxMemoryBytes)
      return skip('Stereo working buffers exceed maxMemoryBytes.');
    let id = existing?.id ?? `recommend-${type}`;
    if (!existing) {
      let suffix = 1;
      while (ids.has(id)) id = `recommend-${type}-${suffix++}`;
      ids.add(id);
    }
    const stage = existing
      ? { ...existing, settings }
      : {
          id,
          type,
          scope:
            scope.kind === 'mix'
              ? { kind: 'mix' }
              : { kind: scope.kind, id: scope.id },
          settings,
        };
    const weight = evidence.reduce(
      (best, finding) =>
        Math.max(
          best,
          options.priorities.find((item) => item.metric === finding.category)
            ?.weight ?? 1,
        ),
      0,
    );
    candidates.push({
      stage,
      backend: backend.id,
      weight,
      step: {
        stageId: id,
        findingIds,
        reason: evidence[0]!.suggestion,
        expectedBenefit: benefit,
        risks: [risk],
        ...estimateProcessing(type, samples),
      },
    });
  }
  if (
    options.intent !== 'deliver' &&
    (scope.kind === 'clip' || scope.kind === 'stem')
  ) {
    consider(
      'declip',
      relevant('clipping'),
      {},
      'Reconstruct short damaged peaks.',
      'Long overloads can remain distorted.',
    );
    consider(
      'echo-reduction',
      relevant('echo'),
      { strength: 0.25 },
      'Reduce delayed repeats.',
      'Rhythmic transients may be attenuated.',
    );
    consider(
      'dereverb',
      relevant('reverb'),
      { strength: 0.2 },
      'Reduce diffuse room tails.',
      'Sustains may sound shortened.',
    );
    consider(
      'denoise',
      relevant('noise'),
      { backend: 'deepfilternet', model: 'builtin', strength: 0.35 },
      'Reduce inferred background noise.',
      'Quiet consonants and breath may be lost.',
    );
    if (options.intent !== 'restore-speech')
      consider(
        'pitch',
        relevant('pitch'),
        {
          target: options.pitchTarget,
          strength: 0.35,
          transitionMs: 100,
          preserveFormants: true,
        },
        'Reduce deviation from selected notes.',
        'Expressive bends may flatten.',
        undefined,
        options.pitchTarget ? undefined : 'Choose an explicit pitch target.',
      );
  }
  if (
    scope.kind === 'mix' &&
    (options.intent === 'produce-vocal' || options.intent === 'balanced')
  ) {
    const evidence = [...relevant('balance'), ...relevant('masking')];
    const levels = evidence.flatMap((item) =>
      item.metrics
        .filter(
          (metric) =>
            metric.name === 'vocalMinusBedDb' && metric.value !== null,
        )
        .map((metric) => metric.value!),
    );
    const settings = mix?.settings as
      | { routes: { role: string; gainDb?: number; enabled?: boolean }[] }
      | undefined;
    const reduce =
      levels.length && levels.every((level) => level < 0)
        ? 'accompaniment'
        : levels.length && levels.every((level) => level > 0)
          ? 'vocal'
          : undefined;
    const routes = settings?.routes.map((route) =>
      route.role === reduce && route.enabled !== false
        ? { ...route, gainDb: Math.max(-96, (route.gainDb ?? 0) - 2) }
        : route,
    );
    consider(
      'vocal-mix',
      evidence,
      { ...settings, routes },
      'Narrow the persistent role imbalance by attenuating the louder role by up to 2 dB.',
      'A global adjustment may weaken intentional contrasts.',
      mix,
      !mix
        ? 'Assign vocal and accompaniment routes first.'
        : !reduce ||
            !settings?.routes.some(
              (route) =>
                route.role === reduce &&
                route.enabled !== false &&
                (route.gainDb ?? 0) > -96,
            )
          ? 'No consistent editable role imbalance.'
          : undefined,
    );
  }
  if (scope.kind === 'mix') {
    const previous = master?.settings as Record<string, unknown> | undefined;
    const settings = { ...previous, ...delivery };
    Reflect.deleteProperty(settings, 'resolved');
    consider(
      'master',
      relevant('delivery'),
      settings,
      'Move the mix toward the requested LUFS and true-peak limits.',
      'Limiting may reduce dynamics. Verify the rendered result.',
      master,
      !delivery
        ? 'Specify delivery targets.'
        : previous &&
            previous.integratedLufs === delivery.integratedLufs &&
            previous.truePeakDbtp === delivery.truePeakDbtp
          ? 'Existing master already requests these targets. Inspect rendered compromises.'
          : undefined,
    );
  }
  const selection = selectSteps(
    candidates,
    limits.maxTimeMs,
    limits.maxTempBytes,
  );
  for (const { stage, step } of selection.overBudget)
    skipped.push({
      type: stage.type,
      reason:
        'Estimated time or temporary storage exceeds the remaining budget.',
      findingIds: step.findingIds,
    });
  const next = [...stages];
  const order = [
    'declip',
    'echo-reduction',
    'dereverb',
    'denoise',
    'tone',
    'level',
    'pitch',
    'effect',
    'vocal-mix',
    'master',
  ];
  for (const { stage } of selection.chosen) {
    const current = next.findIndex((item) => item.id === stage.id);
    if (current >= 0) next[current] = stage;
    else {
      const index = next.findIndex(
        (item) =>
          (sameScope(item) ||
            item.type === 'master' ||
            item.type === 'vocal-mix') &&
          order.indexOf(item.type) > order.indexOf(stage.type),
      );
      next.splice(index < 0 ? next.length : index, 0, stage);
    }
  }
  const steps = next.flatMap((stage) =>
    selection.chosen
      .filter((item) => item.stage.id === stage.id)
      .map((item) => ({ ...item.step, backend: item.backend })),
  );
  const linked = new Set(
    [...steps, ...skipped].flatMap((item) => item.findingIds),
  );
  for (const category of new Set(
    findings
      .filter((item) => item.evidence === 'inferred' && !linked.has(item.id))
      .map((item) => item.category),
  )) {
    skipped.push({
      type: category,
      reason: 'No safe automatic change for this scope, intent or confidence.',
      findingIds: findings
        .filter(
          (item) =>
            item.category === category &&
            item.evidence === 'inferred' &&
            !linked.has(item.id),
        )
        .map((item) => item.id),
    });
  }
  const decision = steps.length
    ? 'propose'
    : skipped.length
      ? 'abstain'
      : 'unchanged';
  return {
    decision,
    stages: next,
    steps,
    skipped,
    alternatives: steps.length
      ? ['Keep the current revision and compare at matched loudness.']
      : [],
    requiredAssets: [],
    estimatedTimeMs: selection.estimatedTimeMs,
    estimatedTempBytes: selection.estimatedTempBytes,
    reasons: steps.length
      ? steps.map((step) => step.reason)
      : skipped.length
        ? skipped.map((item) => item.reason)
        : ['No actionable inference in the measured scope.'],
  };
}

// Planning estimates for one full pass at 48 kHz. Charge a separate stereo
// float buffer per pass and reserve extra passes for model and master work.
export function estimateProcessing(type: string, samples: number) {
  const passes =
    type === 'denoise' ? 8 : type === 'master' ? 4 : type === 'pitch' ? 3 : 2;
  return {
    estimatedTimeMs: 100 + Math.ceil((samples * passes) / 48),
    estimatedTempBytes: samples * 2 * 4 * passes,
  };
}

export function selectSteps<
  T extends { step: RecommendationStep; weight: number },
>(candidates: readonly T[], maxTimeMs: number, maxTempBytes: number) {
  let estimatedTimeMs = 0,
    estimatedTempBytes = 0;
  const accepted = new Set<T>();
  // Spend in priority order, then restore signal order. Equal weights keep
  // the original candidate order regardless of locale or host speed.
  for (const candidate of [...candidates].sort((a, b) => b.weight - a.weight)) {
    const step = candidate.step;
    if (
      estimatedTimeMs + step.estimatedTimeMs > maxTimeMs ||
      estimatedTempBytes + step.estimatedTempBytes > maxTempBytes
    )
      continue;
    accepted.add(candidate);
    estimatedTimeMs += step.estimatedTimeMs;
    estimatedTempBytes += step.estimatedTempBytes;
  }
  return {
    chosen: candidates.filter((candidate) => accepted.has(candidate)),
    overBudget: candidates.filter((candidate) => !accepted.has(candidate)),
    estimatedTimeMs,
    estimatedTempBytes,
  };
}
