import type { QualityEvaluation, QualityMetric } from '@opencut/shared';

type Spectrum = {
  centersHz: number[];
  frames: number;
  activeFraction: number;
  octaveDb: (number | null)[];
  crestDb: number | null;
  rmsDbfs: number | null;
  peakDbfs: number | null;
};
export type ComparisonReading = {
  integratedLufs: number | null;
  truePeakDbtp: number | null;
  loudnessRangeLu: number | null;
};
export type ComparisonFeature = 'tone' | 'level' | 'dynamics';
export type ComparisonInput = {
  id: string;
  reading: ComparisonReading;
  startSample: number;
  endSample: number;
};
type Measure = {
  name: string;
  unit: string;
  domain: QualityMetric['domain'];
  value: number | null;
  uncertainty: string;
  confidence: number;
  methodVersion: string;
};
const finite = (value: number | null): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const methodVersion = 'comparison-stereo-48k-1';
const key = (m: Measure) =>
  JSON.stringify([m.domain, m.name, m.unit, m.methodVersion]);

function qualityMeasures(
  evaluation: QualityEvaluation,
  side: 'baseline' | 'candidate',
) {
  return evaluation.metrics.map((m): Measure => ({
    name: m.name,
    unit: m.unit,
    domain: m.domain,
    value: m[side],
    confidence: m.confidence,
    uncertainty: m.uncertainty,
    methodVersion: m.methodVersion,
  }));
}

function differences(left: Measure[], right: Measure[]) {
  const a = new Map(left.map((m) => [key(m), m]));
  const b = new Map(right.map((m) => [key(m), m]));
  return [...new Set([...a.keys(), ...b.keys()])].sort().map((id) => {
    const l = a.get(id),
      r = b.get(id);
    const { name, domain, unit, methodVersion } = (l ?? r)!;
    const x = l?.value ?? null,
      y = r?.value ?? null;
    const delta = finite(x) && finite(y) ? y - x : null;
    const uncertainty = [
      ...new Set([l?.uncertainty, r?.uncertainty].filter(Boolean)),
    ].join(' ');
    return {
      name,
      domain,
      unit,
      methodVersion,
      left: x,
      right: y,
      delta,
      confidence: delta === null ? 0 : Math.min(l!.confidence, r!.confidence),
      uncertainty,
      ...(delta === null
        ? {
            reason:
              !l || !r
                ? 'No corresponding measure in the same domain and method.'
                : 'Measurement unavailable on one or both sides.',
          }
        : {}),
    };
  });
}

function profile(
  s: Spectrum,
  reading: ComparisonReading,
  features: readonly ComparisonFeature[],
  domain: 'pcm' | 'matched',
) {
  const measures: Measure[] = [];
  const add = (
    name: string,
    unit: string,
    value: number | null,
    uncertainty: string,
    confidence: number,
  ) => {
    measures.push({
      name,
      unit,
      value: finite(value) ? value : null,
      domain,
      uncertainty,
      confidence: finite(value) ? confidence : 0,
      methodVersion,
    });
  };
  if (features.includes('tone'))
    s.centersHz.forEach((hz, i) =>
      add(
        `octave${hz}Hz`,
        'dB',
        s.octaveDb[i] ?? null,
        'Relative to total stereo power. Hann windows of 4096 frames blur band edges. Bands below -100 dB are unavailable.',
        s.frames < 8192 ? 0.25 : 0.8,
      ),
    );
  if (features.includes('level'))
    add(
      'integratedLufs',
      'LUFS',
      reading.integratedLufs,
      'Integrated gated loudness over the selected interval.',
      0.9,
    );
  if (features.includes('dynamics')) {
    add(
      'crestDb',
      'dB',
      s.crestDb,
      'Sample peak relative to full-window RMS, sensitive to isolated peaks and pauses.',
      0.8,
    );
    add(
      'loudnessRangeLu',
      'LU',
      s.frames < 144000 ? null : reading.loudnessRangeLu,
      'Short-term loudness range needs at least three seconds. Short selections can understate variation.',
      s.frames < 480000 ? 0.35 : 0.8,
    );
  }
  return measures;
}

function materialMismatch(a: Spectrum, b: Spectrum) {
  const reasons: string[] = [];
  if (
    a.rmsDbfs === null ||
    b.rmsDbfs === null ||
    !a.activeFraction ||
    !b.activeFraction
  )
    reasons.push('Silence or insufficient active material.');
  if (Math.abs(a.activeFraction - b.activeFraction) > 0.45)
    reasons.push('Active-window coverage differs substantially.');
  if (Math.max(a.frames, b.frames) > 2 * Math.min(a.frames, b.frames))
    reasons.push('Selected durations differ by more than a factor of two.');
  let overlap = 0;
  for (let i = 0; i < a.octaveDb.length; i++) {
    const x = a.octaveDb[i],
      y = b.octaveDb[i];
    if (x != null && y != null)
      overlap += Math.min(10 ** (x / 10), 10 ** (y / 10));
  }
  if (overlap < 0.25)
    reasons.push(
      'Little overlap in octave-band power. Material may be unrelated.',
    );
  return reasons;
}

export function referenceEvidence(
  sha256: string,
  features: readonly ComparisonFeature[],
  reference: {
    spectrum: Spectrum;
    reading: ComparisonReading;
    startSample: number;
    endSample: number;
    totalSamples: number;
  },
  inputs: readonly (ComparisonInput & { spectrum: Spectrum })[],
) {
  const { spectrum, reading, startSample, endSample, totalSamples } = reference;
  const measures = profile(spectrum, reading, features, 'pcm');
  const comparisons = inputs.map((input) => {
    const mismatches = materialMismatch(input.spectrum, spectrum);
    const metrics = differences(
      profile(input.spectrum, input.reading, features, 'pcm'),
      measures,
    );
    const measurable = metrics.some((m) => m.delta !== null);
    if (!measurable)
      mismatches.push('No requested feature has comparable measurements.');
    const confidence =
      !measurable || !spectrum.activeFraction || !input.spectrum.activeFraction
        ? 0
        : mismatches.length
          ? 0.15
          : Math.min(
              0.75,
              spectrum.frames / 144000,
              input.spectrum.frames / 144000,
            );
    return {
      id: input.id,
      mismatches,
      confidence,
      comparable: confidence >= 0.5,
      metrics: metrics.map((m) => ({
        ...m,
        confidence: Math.min(confidence, m.confidence),
      })),
    };
  });
  return {
    sha256,
    features: measures,
    coverage: {
      startSample,
      endSample,
      totalSamples,
      sampleRateHz: 48000,
      activeFraction: spectrum.activeFraction,
    },
    confidence: comparisons.length
      ? Math.min(...comparisons.map((c) => c.confidence))
      : 0,
    mismatches: comparisons.flatMap((c) =>
      c.mismatches.map((reason) => ({ id: c.id, reason })),
    ),
    comparisons,
    limitations: [
      'Deltas are reference minus render. Aggregate similarity cannot establish common content, instrumentation or artistic suitability.',
      'Activity and octave overlap are heuristics. Confidence is descriptive, not a probability.',
    ],
  };
}

export function referenceAuthorized(raw: unknown) {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('reference' in raw) ||
    raw.reference === undefined
  )
    return true;
  const ref = raw.reference;
  return Boolean(
    ref &&
    typeof ref === 'object' &&
    Object.hasOwn(ref, 'authorized') &&
    'authorized' in ref &&
    ref.authorized === true,
  );
}

export function referenceMasterTarget(
  reference: ReturnType<typeof referenceEvidence>,
  baselineId: string,
  baseline: ComparisonReading,
  constraints: readonly {
    metric: string;
    operator: 'lte' | 'gte' | 'eq';
    value: number;
  }[],
) {
  const comparison = reference.comparisons.find((c) => c.id === baselineId);
  const level = comparison?.metrics.find((m) => m.name === 'integratedLufs');
  if (
    !comparison?.comparable ||
    !level ||
    level.delta === null ||
    level.confidence < 0.5 ||
    !finite(baseline.integratedLufs) ||
    !finite(baseline.truePeakDbtp)
  )
    return null;
  // Restrict the proposal to a uniform gain. No limiting or dynamic reshaping.
  let ceiling = -1;
  let lower = Math.max(-40, baseline.integratedLufs - 2);
  let upper = Math.min(-8, baseline.integratedLufs + 2);
  for (const rule of constraints) {
    if (rule.metric === 'truePeakDbtp' && rule.operator === 'lte')
      ceiling = Math.min(ceiling, rule.value);
    else if (rule.metric === 'integratedLufs') {
      if (rule.operator !== 'gte') upper = Math.min(upper, rule.value);
      if (rule.operator !== 'lte') lower = Math.max(lower, rule.value);
    } else if (!(
      rule.metric === 'clippedSamples' &&
      rule.operator !== 'gte' &&
      rule.value === 0
    ))
      return null;
  }
  upper = Math.min(
    upper,
    baseline.integratedLufs + ceiling - baseline.truePeakDbtp - 0.3,
  );
  if (ceiling < -8 || lower > upper) return null;
  const integratedLufs = Math.max(
    lower,
    Math.min(upper, baseline.integratedLufs + level.delta),
  );
  const gain = integratedLufs - baseline.integratedLufs;
  if (
    Math.abs(gain) < 0.1 ||
    Math.abs(level.delta - gain) >= Math.abs(level.delta)
  )
    return null;
  return {
    integratedLufs,
    truePeakDbtp: ceiling,
    toleranceLu: 0.1,
    maxGainDb: 2,
    maxReductionDb: 0,
    maxLraLossLu: 0,
  };
}

export async function comparisonEvidence(
  baselineId: string,
  evaluations: readonly QualityEvaluation[],
  inputs: readonly ComparisonInput[],
  measureCopy: (
    id: string,
    gainDb: number,
  ) => Promise<{ spectrum: Spectrum; reading: ComparisonReading }>,
) {
  if (
    !evaluations.length ||
    evaluations.length > 16 ||
    new Set([baselineId, ...evaluations.map((e) => e.candidateId)]).size !==
      evaluations.length + 1 ||
    evaluations.some((e) => e.baselineId !== baselineId)
  )
    throw new RangeError(
      'Expected one unchanged baseline and 1–16 distinct candidates.',
    );
  const byId = new Map(inputs.map((input) => [input.id, input]));
  if (
    byId.size !== inputs.length ||
    inputs.some(
      (input) =>
        input.id !== baselineId &&
        !evaluations.some((e) => e.candidateId === input.id),
    )
  )
    throw new RangeError('Duplicate or unknown comparison input.');
  const baseline = byId.get(baselineId);
  const valid = evaluations.filter((e) => e.valid);
  const ids = [baselineId, ...evaluations.map((e) => e.candidateId)].sort();
  const exclusions = new Map<string, string[]>();
  const quality = new Map<string, Measure[]>();
  const first = valid[0] ?? evaluations.find((e) => e.metrics.length);
  if (first) quality.set(baselineId, qualityMeasures(first, 'baseline'));
  for (const evaluation of evaluations) {
    quality.set(
      evaluation.candidateId,
      qualityMeasures(evaluation, 'candidate'),
    );
    if (!evaluation.valid)
      exclusions.set(evaluation.candidateId, [
        'Invalid quality evaluation.',
        ...evaluation.failures.map((f) => `${f.code} ${f.message}`),
      ]);
  }
  for (const id of ids) {
    const input = byId.get(id);
    const reasons = exclusions.get(id) ?? [];
    if (
      !baseline ||
      !input ||
      !Number.isSafeInteger(input.startSample) ||
      !Number.isSafeInteger(input.endSample) ||
      input.startSample < 0 ||
      input.startSample !== baseline.startSample ||
      input.endSample !== baseline.endSample ||
      input.endSample <= input.startSample
    )
      reasons.push('Missing or mismatched sample range.');
    if (!input || !finite(input.reading.integratedLufs))
      reasons.push(
        'Integrated loudness unavailable. Silence cannot be matched.',
      );
    if (reasons.length) exclusions.set(id, reasons);
  }
  if (exclusions.has(baselineId)) {
    for (const id of ids)
      if (!exclusions.has(id))
        exclusions.set(id, ['Unchanged baseline is unavailable for matching.']);
  }
  const eligible = ids.filter((id) => !exclusions.has(id));
  const targetLufs =
    eligible.length >= 2
      ? Math.min(...eligible.map((id) => byId.get(id)!.reading.integratedLufs!))
      : null;
  const gains = new Map<string, number>();
  const matched = new Map<string, Measure[]>();
  const spectra = new Map<string, Spectrum>();
  if (targetLufs !== null)
    for (const id of eligible) {
      const input = byId.get(id)!;
      const gain = Math.min(0, targetLufs - input.reading.integratedLufs!);
      const { spectrum, reading } = await measureCopy(id, gain);
      if (
        spectrum.frames !== input.endSample - input.startSample ||
        !finite(reading.integratedLufs) ||
        Math.abs(reading.integratedLufs - targetLufs) > 0.3 ||
        !spectrum.activeFraction
      ) {
        exclusions.set(id, [
          'Matched coverage, activity or measured loudness outside tolerance (0.3 LU).',
        ]);
        continue;
      }
      gains.set(id, gain);
      spectra.set(id, spectrum);
      const measures = profile(
        spectrum,
        reading,
        ['tone', 'level', 'dynamics'],
        'matched',
      );
      for (const [name, value] of [
        ['rmsDbfs', spectrum.rmsDbfs],
        ['peakDbfs', spectrum.peakDbfs],
      ] as const)
        measures.push({
          name,
          value,
          unit: 'dBFS',
          domain: 'matched',
          confidence: value === null ? 0 : 0.95,
          uncertainty:
            'Measured on the downward-gained float copy. Sample peaks exclude intersample peaks.',
          methodVersion,
        });
      matched.set(id, measures);
    }
  if (targetLufs !== null && !matched.has(baselineId)) {
    for (const id of matched.keys())
      exclusions.set(id, [
        'Unchanged baseline failed matched-copy verification.',
      ]);
    matched.clear();
    gains.clear();
    spectra.clear();
  }
  const absolute = ids.map((id) => ({
    id,
    reading: byId.get(id)?.reading ?? null,
    metrics: (quality.get(id) ?? []).filter(
      (m) =>
        m.domain !== 'matched' && !m.uncertainty.startsWith('RMS matched.'),
    ),
  }));
  const pairs = [];
  for (let i = 0; i < ids.length; i++)
    for (let j = i + 1; j < ids.length; j++) {
      const leftId = ids[i]!,
        rightId = ids[j]!;
      const reasons = [
        ...(exclusions.get(leftId) ?? []),
        ...(exclusions.get(rightId) ?? []),
      ];
      const left = spectra.get(leftId),
        right = spectra.get(rightId);
      if (left && right) reasons.push(...materialMismatch(left, right));
      else if (!reasons.length)
        reasons.push('Insufficient measurable renders for matching.');
      const comparable = reasons.length === 0;
      const metrics =
        left && right
          ? differences(matched.get(leftId)!, matched.get(rightId)!)
          : [];
      const qualityDifferences = differences(
        quality.get(leftId) ?? [],
        quality.get(rightId) ?? [],
      );
      pairs.push({
        leftId,
        rightId,
        comparable,
        reasons: [...new Set(reasons)],
        metrics: comparable
          ? metrics
          : metrics.map((m) => ({
              ...m,
              confidence: Math.min(0.15, m.confidence),
            })),
        qualityDifferences: comparable ? qualityDifferences : [],
      });
    }
  return {
    absolute,
    match: {
      targetLufs,
      gainsDb: Object.fromEntries(gains),
      coverage: ids.map((id) => ({
        id,
        startSample: byId.get(id)?.startSample ?? null,
        endSample: byId.get(id)?.endSample ?? null,
        matched: gains.has(id),
        reasons: exclusions.get(id) ?? [],
      })),
    },
    pairs,
    limitations: [
      'Pair deltas are right minus left. Quality differences compare measures against the same unchanged baseline, including separately identified RMS-relative measures.',
      'Gain matching uses no limiting. Gating can prevent exact matching. Matched level alone is not improvement evidence.',
    ],
  };
}
