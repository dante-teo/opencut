export type RankingPriority = { metric: string; weight: number };
export type RankingMeasure = {
  baseline: number;
  candidate: number;
  uncertainty: number;
  target?: number;
};
export type RankingEntry = {
  id: string;
  changes: number;
  reasons: string[];
  measures: Map<string, RankingMeasure>;
  evidenceFailures?: string[];
};
export type SelectionRevision = {
  definition: string;
  revisionId: string;
  stages: readonly unknown[];
  sources: readonly unknown[];
  backends: readonly unknown[];
};
export type SelectionConstraint = {
  metric: string;
  unit: string;
  operator: 'lte' | 'gte' | 'eq';
  value: number;
};
export type VerifiedSelectionEntry = RankingEntry & {
  revision: SelectionRevision;
  valid: boolean;
  comparable: boolean;
  absolute: Map<string, { unit: string; value: number | null }>;
};
type Rule = {
  unit: string;
  direction: 'lower' | 'higher' | 'target';
  normalizationSpan: number;
  targetSource: 'reference' | 'zero' | null;
};
const lower = (unit: string, normalizationSpan: number): Rule => ({
  unit,
  direction: 'lower',
  normalizationSpan,
  targetSource: null,
});
const reference = (unit: string, normalizationSpan: number): Rule => ({
  unit,
  direction: 'target',
  normalizationSpan,
  targetSource: 'reference',
});
export const selectionMetrics: Record<string, Rule> = {
  clippedSamples: lower('count', 100),
  flatSamples: lower('count', 100),
  spectralLoss: lower('dB', 3),
  transientLoss: {
    unit: 'dB',
    direction: 'target',
    normalizationSpan: 3,
    targetSource: 'zero',
  },
  worstActiveLoss: lower('dB', 3),
  lostActiveFraction: lower('ratio', 0.1),
  waveformResidual: lower('ratio', 0.2),
  distortionResidual: lower('ratio', 0.2),
  worstActiveResidual: lower('ratio', 0.2),
  maximumJump: lower('ratio', 0.2),
  quietResidual: lower('dBFS', 6),
  integratedLufs: reference('LUFS', 6),
  loudnessRangeLu: reference('LU', 4),
  crestFactorDb: reference('dB', 4),
};
type ReferenceRow = {
  id: string;
  comparable: boolean;
  confidence: number;
  mismatches: readonly string[];
  metrics: readonly {
    name: string;
    unit: string;
    left: number | null;
    right: number | null;
    confidence: number;
  }[];
};

/** Only consume the absolute profiles produced by a fresh authorized comparison. */
export function referenceSelectionMeasure(
  metric: string,
  baseline: ReferenceRow | undefined,
  candidate: ReferenceRow | undefined,
): RankingMeasure | undefined {
  const rule = selectionMetrics[metric];
  if (!rule || rule.targetSource !== 'reference') return;
  const name = metric === 'crestFactorDb' ? 'crestDb' : metric;
  const read = (row: ReferenceRow | undefined) => {
    if (
      !row?.comparable ||
      row.mismatches.length ||
      !(row.confidence >= 0.5 && row.confidence <= 1)
    )
      return;
    const m = row.metrics.find(
      (item) => item.name === name && item.unit === rule.unit,
    );
    if (
      !m ||
      !(m.confidence >= 0.5 && m.confidence <= 1) ||
      m.left === null ||
      m.right === null ||
      !Number.isFinite(m.left) ||
      !Number.isFinite(m.right)
    )
      return;
    return {
      value: m.left,
      target: m.right,
      confidence: Math.min(row.confidence, m.confidence),
    };
  };
  const a = read(baseline),
    b = read(candidate);
  if (!a || !b || a.target !== b.target) return;
  const uncertainty =
    baseline === candidate
      ? 0
      : (1 - Math.min(a.confidence, b.confidence)) * rule.normalizationSpan;
  return {
    baseline: a.value,
    candidate: b.value,
    target: a.target,
    uncertainty,
  };
}

type SelectionEvaluation = {
  baselineId: string;
  candidateId: string;
  valid: boolean;
  failures: readonly { code: string; message: string }[];
  metrics: readonly {
    name: string;
    unit: string;
    domain: string;
    state: string;
    baseline: number | null;
    candidate: number | null;
    confidence: number;
  }[];
};

/** Convert only fresh quality and reference results. Serialized ranking rows are never inputs. */
export function selectionEvidence(
  baselineId: string,
  candidates: readonly { id: string; definition: string; revisionId: string }[],
  revisions: ReadonlyMap<string, SelectionRevision>,
  evaluations: readonly SelectionEvaluation[],
  coverage: readonly {
    id: string;
    matched: boolean;
    reasons: readonly string[];
  }[],
  references: readonly ReferenceRow[],
  priorities: readonly RankingPriority[],
  identity: (value: unknown) => string,
): VerifiedSelectionEntry[] {
  const baseRevision = revisions.get(baselineId);
  const baseReference = references.find((row) => row.id === baselineId);
  const reports = evaluations
    .filter((e) => e.baselineId === baselineId)
    .sort((a, b) =>
      bySelectionId({ id: a.candidateId }, { id: b.candidateId }),
    );
  const anchor =
    reports.find((e) => e.valid && e.metrics.length) ??
    reports.find((e) => e.metrics.length);
  const original = baseRevision?.stages ?? [];
  return [...candidates].sort(bySelectionId).map((item) => {
    const { id } = item;
    const baseline = id === baselineId;
    const report = baseline
      ? anchor
      : reports.find((e) => e.candidateId === id);
    const covered = coverage.find((row) => row.id === id);
    const revision = revisions.get(id);
    const reasons = [...(covered?.reasons ?? [])];
    if (!baseline && report && !report.valid)
      reasons.push(...report.failures.map((f) => `${f.code} ${f.message}`));
    const evidenceFailures: string[] = [];
    if (
      !revision ||
      revision.revisionId !== item.revisionId ||
      revision.definition !== item.definition
    )
      evidenceFailures.push(
        'Missing or inconsistent verified render revision.',
      );
    const measures = new Map<string, RankingMeasure>();
    const absolute: VerifiedSelectionEntry['absolute'] = new Map();
    const side = baseline ? 'baseline' : 'candidate';
    const metrics = report?.metrics ?? [];
    // Prefer decoded delivery evidence when a delivery was evaluated. Never substitute matched values for absolute bounds.
    for (const domain of ['pcm', 'decoded']) {
      for (const metric of metrics) {
        if (metric.domain !== domain) continue;
        const value = metric[side];
        absolute.set(metric.name, {
          unit: metric.unit,
          value:
            value !== null &&
            Number.isFinite(value) &&
            (baseline || metric.state === 'measured')
              ? value
              : null,
        });
      }
    }
    for (const { metric } of priorities) {
      const rule = selectionMetrics[metric];
      if (!rule) continue;
      if (rule.targetSource === 'reference') {
        const value = referenceSelectionMeasure(
          metric,
          baseReference,
          references.find((row) => row.id === id),
        );
        if (value) measures.set(metric, value);
        else
          evidenceFailures.push(
            `No applicable authorized reference for ${metric}.`,
          );
        continue;
      }
      const domain =
        metric === 'clippedSamples' || metric === 'flatSamples'
          ? 'pcm'
          : 'matched';
      const matches = (m: SelectionEvaluation['metrics'][number]) =>
        m.name === metric && m.unit === rule.unit && m.domain === domain;
      const reading = baseline
        ? (reports
            .filter((e) => e.valid)
            .flatMap((e) => e.metrics)
            .find(
              (m) =>
                matches(m) &&
                m.state === 'measured' &&
                m.confidence > 0 &&
                m.confidence <= 1 &&
                Number.isFinite(m.baseline),
            ) ?? metrics.find(matches))
        : metrics.find(matches);
      if (
        !reading ||
        reading.state !== 'measured' ||
        !(reading.confidence > 0 && reading.confidence <= 1)
      )
        continue;
      const a = reading.baseline,
        b = reading[side];
      if (
        a === null ||
        b === null ||
        !Number.isFinite(a) ||
        !Number.isFinite(b)
      )
        continue;
      measures.set(metric, {
        baseline: a,
        candidate: b,
        uncertainty: baseline
          ? 0
          : (1 - reading.confidence) * rule.normalizationSpan,
        ...(rule.targetSource === 'zero' ? { target: 0 } : {}),
      });
    }
    const stages = revision?.stages ?? [];
    let changes = 0;
    for (
      let index = 0;
      index < Math.max(original.length, stages.length);
      index++
    ) {
      if (
        index >= original.length ||
        index >= stages.length ||
        identity(original[index]) !== identity(stages[index])
      )
        changes++;
    }
    return {
      id,
      changes,
      reasons,
      evidenceFailures,
      measures,
      absolute,
      valid: baseline
        ? Boolean(anchor?.metrics.length && baseRevision)
        : report?.valid === true,
      comparable: covered?.matched === true,
      revision: revision ?? {
        definition: item.definition,
        revisionId: '',
        stages: [],
        sources: [],
        backends: [],
      },
    };
  });
}

export function bySelectionId(a: { id: string }, b: { id: string }) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
export function rankAudio(
  baselineId: string,
  entries: RankingEntry[],
  priorities: RankingPriority[],
  minimumImprovement = 0.05,
) {
  if (
    !Array.isArray(entries) ||
    entries.length < 1 ||
    entries.length > 17 ||
    !Array.isArray(priorities) ||
    entries.some(
      (e) =>
        !e ||
        typeof e.id !== 'string' ||
        !e.id.trim() ||
        !Number.isSafeInteger(e.changes) ||
        e.changes < 0 ||
        !(e.measures instanceof Map) ||
        !Array.isArray(e.reasons) ||
        e.reasons.some((reason: unknown) => typeof reason !== 'string'),
    ) ||
    priorities.some((p) => !p || typeof p.metric !== 'string')
  )
    throw new RangeError('Invalid selection entries or priorities.');
  const sorted = [...entries].sort(bySelectionId);
  if (
    !sorted.some((e) => e.id === baselineId) ||
    new Set(sorted.map((e) => e.id)).size !== sorted.length ||
    !priorities.length ||
    new Set(priorities.map((p) => p.metric)).size !== priorities.length ||
    priorities.some(
      (p) =>
        !Object.hasOwn(selectionMetrics, p.metric) ||
        !Number.isFinite(p.weight) ||
        p.weight <= 0,
    ) ||
    !Number.isFinite(minimumImprovement) ||
    minimumImprovement < 0 ||
    minimumImprovement > 1
  )
    throw new RangeError('Invalid selection configuration.');
  const ordered = [...priorities].sort((a, b) =>
    bySelectionId({ id: a.metric }, { id: b.metric }),
  );
  const scale = Math.max(...ordered.map((p) => p.weight));
  const sum = ordered.reduce((n, p) => n + p.weight / scale, 0);
  const weights = ordered.map((p) => ({
    metric: p.metric,
    weight: p.weight / scale / sum,
  }));
  const rejected: { id: string; reasons: string[] }[] = [];
  const reasons: string[] = [];
  const baseline = sorted.find((e) => e.id === baselineId)!;
  if (baseline.changes !== 0)
    throw new RangeError('Expected the unchanged baseline.');
  const baselineFailures = [...(baseline.evidenceFailures ?? [])];
  for (const { metric } of weights) {
    const m = baseline.measures.get(metric);
    if (
      !m ||
      !Number.isFinite(m.baseline) ||
      !Number.isFinite(m.candidate) ||
      m.baseline !== m.candidate ||
      !Number.isFinite(m.uncertainty) ||
      m.uncertainty < 0 ||
      (selectionMetrics[metric]!.direction === 'target' &&
        !Number.isFinite(m.target))
    )
      baselineFailures.push(`No reliable baseline for ${metric}.`);
  }
  if (baselineFailures.length) {
    const unavailable = [...new Set(baselineFailures)].sort();
    reasons.push(...unavailable);
    for (const entry of sorted)
      rejected.push({
        id: entry.id,
        reasons: [
          ...new Set([
            ...entry.reasons,
            ...(entry.evidenceFailures ?? []),
            ...unavailable,
          ]),
        ].sort(),
      });
  }
  const rows = (baselineFailures.length ? [] : sorted).flatMap((entry) => {
    const failures = [...entry.reasons, ...(entry.evidenceFailures ?? [])];
    for (const { metric } of weights) {
      const m = entry.measures.get(metric),
        base = baseline.measures.get(metric);
      if (
        !m ||
        !base ||
        ![m.baseline, m.candidate, m.uncertainty].every(Number.isFinite) ||
        m.uncertainty < 0 ||
        m.baseline !== base.candidate ||
        (selectionMetrics[metric]!.direction === 'target' &&
          (!Number.isFinite(m.target) || m.target !== base.target))
      ) {
        failures.push(`Missing or inconsistent ${metric} evidence.`);
        continue;
      }
    }
    if (failures.length) {
      rejected.push({ id: entry.id, reasons: [...new Set(failures)].sort() });
      return [];
    }
    let uncertainty = 0;
    const contributions = weights.map(({ metric, weight }) => {
      const m = entry.measures.get(metric)!,
        rule = selectionMetrics[metric]!;
      const delta =
        rule.direction === 'target'
          ? Math.abs(m.baseline - m.target!) - Math.abs(m.candidate - m.target!)
          : (m.candidate - m.baseline) * (rule.direction === 'higher' ? 1 : -1);
      if (!Number.isFinite(delta))
        throw new RangeError(`Unrepresentable difference for ${metric}.`);
      const margin = entry === baseline ? 0 : m.uncertainty;
      const normalizedDelta =
        Math.sign(delta) *
          Math.min(
            1,
            Math.max(0, Math.abs(delta) - margin) / rule.normalizationSpan,
          ) || 0;
      uncertainty += weight * Math.min(1, margin / rule.normalizationSpan);
      return {
        metric,
        weight,
        normalizedDelta,
        contribution: weight * normalizedDelta,
        delta,
        uncertainty: margin,
      };
    });
    const score = Math.max(
      -1,
      Math.min(
        1,
        contributions.reduce((n, c) => n + c.contribution, 0),
      ),
    );
    return [
      {
        id: entry.id,
        changes: entry.changes,
        score,
        uncertainty,
        contributions,
        tradeoffs: contributions
          .filter((c) => c.delta < 0)
          .map((c) => c.metric),
      },
    ];
  });
  const ties: string[][] = [];
  const ranking: typeof rows = [];
  const pending = rows.sort((a, b) => b.score - a.score || bySelectionId(a, b));
  const retained = pending.find((row) => row.id === baselineId);
  if (
    retained &&
    !pending.some(
      (row) => row.score > Math.max(minimumImprovement, row.uncertainty),
    )
  )
    reasons.push('No supported improvement above the minimum.');
  while (pending.length) {
    const leader = pending.shift()!;
    const group = [leader];
    for (let i = pending.length - 1; i >= 0; i--) {
      const row = pending[i]!;
      if (leader.score - row.score <= leader.uncertainty + row.uncertainty)
        group.push(...pending.splice(i, 1));
    }
    group.sort(
      (a, b) =>
        Number(b.id === baselineId) - Number(a.id === baselineId) ||
        a.changes - b.changes ||
        bySelectionId(a, b),
    );
    if (group.length > 1) ties.push(group.map((row) => row.id));
    ranking.push(...group);
  }
  if (
    retained &&
    ranking[0] !== retained &&
    ranking[0]!.score <= Math.max(minimumImprovement, ranking[0]!.uncertainty)
  ) {
    ranking.splice(ranking.indexOf(retained), 1);
    ranking.unshift(retained);
    if (!reasons.length)
      reasons.push('Tie winner lacks a meaningful improvement.');
  }
  if (!ranking.length) reasons.push('No eligible revision.');
  const selectedId = ranking[0]?.id ?? null;
  const decision: 'abstain' | 'baseline' | 'selected' =
    selectedId === null
      ? 'abstain'
      : selectedId === baselineId
        ? 'baseline'
        : 'selected';
  return {
    decision,
    selectedId,
    orderedIds: ranking.map((row) => row.id),
    ranking,
    rejected,
    ties,
    reasons,
    releaseApproved: false as const,
  };
}

/** Internal boundary for freshly verified comparison evidence. Never pass untrusted request rows here. */
export function selectVerifiedAudio(
  comparisonId: string,
  baselineId: string,
  entries: VerifiedSelectionEntry[],
  priorities: RankingPriority[],
  constraints: SelectionConstraint[],
  metricUnits: Readonly<Record<string, string>>,
  identity: (input: unknown) => string,
  minimumImprovement = 0.05,
) {
  if (
    typeof comparisonId !== 'string' ||
    !comparisonId.trim() ||
    !Array.isArray(constraints) ||
    constraints.length > 64
  )
    throw new RangeError('INVALID_REQUEST: Invalid comparison or constraints.');
  const bounds = new Map<string, { lower: number; upper: number }>();
  for (const rule of constraints) {
    if (
      !rule ||
      typeof rule.metric !== 'string' ||
      !Object.hasOwn(metricUnits, rule.metric) ||
      typeof rule.unit !== 'string' ||
      rule.unit !== metricUnits[rule.metric] ||
      !['lte', 'gte', 'eq'].includes(rule.operator) ||
      !Number.isFinite(rule.value)
    )
      throw new RangeError(
        'INVALID_REQUEST: Invalid constraint metric, unit, operator or value.',
      );
    const range = bounds.get(rule.metric) ?? {
      lower: -Infinity,
      upper: Infinity,
    };
    if (rule.operator !== 'lte')
      range.lower = Math.max(range.lower, rule.value);
    if (rule.operator !== 'gte')
      range.upper = Math.min(range.upper, rule.value);
    if (range.lower > range.upper)
      throw new RangeError(
        `CONSTRAINT_CONFLICT: Impossible bounds for ${rule.metric}.`,
      );
    bounds.set(rule.metric, range);
  }
  const metrics = [...bounds.keys()].sort();
  const checked = entries.map((entry) => {
    const reasons = [...entry.reasons];
    const evidenceFailures = [...(entry.evidenceFailures ?? [])];
    if (entry.valid !== true)
      evidenceFailures.push('Invalid quality evaluation.');
    if (entry.comparable !== true)
      evidenceFailures.push('Comparison is unavailable or incompatible.');
    const revision = entry.revision;
    if (
      !revision ||
      typeof revision.definition !== 'string' ||
      !revision.definition.trim() ||
      typeof revision.revisionId !== 'string' ||
      !revision.revisionId.trim() ||
      !Array.isArray(revision.stages) ||
      !Array.isArray(revision.sources) ||
      !Array.isArray(revision.backends)
    )
      evidenceFailures.push('Incomplete revision provenance.');
    for (const metric of metrics) {
      const reading = entry.absolute.get(metric);
      const range = bounds.get(metric)!;
      if (
        !reading ||
        reading.unit !== metricUnits[metric] ||
        typeof reading.value !== 'number' ||
        !Number.isFinite(reading.value)
      )
        evidenceFailures.push(`Missing absolute ${metric} evidence.`);
      else if (reading.value < range.lower || reading.value > range.upper)
        reasons.push(
          `Hard constraint failed for ${metric} (${reading.value} ${reading.unit}).`,
        );
    }
    return { ...entry, reasons, evidenceFailures };
  });
  const result = rankAudio(baselineId, checked, priorities, minimumImprovement);
  const selectedRevision =
    checked.find((entry) => entry.id === result.selectedId)?.revision ?? null;
  const effectiveBounds = metrics.map((metric) => {
    const range = bounds.get(metric)!;
    return {
      metric,
      unit: metricUnits[metric],
      lower: Number.isFinite(range.lower) ? range.lower : null,
      upper: Number.isFinite(range.upper) ? range.upper : null,
    };
  });
  const effectivePriorities = [...priorities].sort((a, b) =>
    bySelectionId({ id: a.metric }, { id: b.metric }),
  );
  const selectionId = identity({
    version: 1,
    comparisonId,
    baselineId,
    priorities: effectivePriorities,
    minimumImprovement,
    constraints: effectiveBounds,
    result,
    selectedRevision,
  });
  return { ...result, comparisonId, selectionId, selectedRevision };
}
