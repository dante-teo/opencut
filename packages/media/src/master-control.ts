export interface MasterTarget {
  integratedLufs: number;
  truePeakDbtp: number;
  toleranceLu: number;
  maxGainDb: number;
  maxReductionDb: number;
  maxLraLossLu: number;
  resolved?:
    | { gainDb: number; limiterCeilingDbtp: number; premasterSha256: string }
    | undefined;
}
export interface MasterReading {
  integratedLufs: number | null;
  truePeakDbtp: number | null;
  loudnessRangeLu: number | null;
  crestFactorDb: number | null;
  samplePeakDbfs: number | null;
  clippedSamples: number;
}

export function sampleStats(samples: Float32Array) {
  let peak = 0,
    energy = 0,
    clippedSamples = 0;
  for (const value of samples) {
    if (!Number.isFinite(value)) throw new Error('Non-finite master PCM.');
    peak = Math.max(peak, Math.abs(value));
    energy += value * value;
    if (Math.abs(value) >= 1) clippedSamples++;
  }
  return {
    samplePeakDbfs: peak ? 20 * Math.log10(peak) : null,
    crestFactorDb: peak
      ? 20 * Math.log10(peak / Math.sqrt(energy / samples.length))
      : null,
    clippedSamples,
  };
}

export function masterGain(
  target: MasterTarget,
  input: MasterReading,
  ceiling = target.truePeakDbtp,
  reduction = target.maxReductionDb,
) {
  if (input.integratedLufs === null || input.truePeakDbtp === null) return 0;
  const gap = target.integratedLufs - input.integratedLufs;
  const desired =
    Math.abs(gap) <= target.toleranceLu && input.truePeakDbtp <= ceiling
      ? 0
      : gap;
  return Math.max(
    -target.maxGainDb,
    Math.min(
      target.maxGainDb,
      desired,
      ceiling - input.truePeakDbtp + reduction,
    ),
  );
}

// Offline linked lookahead uses future samples without delaying the timeline.
// A reverse pass bounds attack slope, then a forward pass smooths release.
// Independent oversampled metering decides whether intersample peaks need a retry.
export function renderMasterPcm(
  input: Float32Array,
  rate: number,
  channels: number,
  gainDb: number,
  ceilingDbtp: number,
  reductionLimitDb: number,
  signal?: AbortSignal,
) {
  if (
    ![44100, 48000].includes(rate) ||
    ![1, 2].includes(channels) ||
    !input.length ||
    input.length % channels ||
    ![gainDb, ceilingDbtp, reductionLimitDb].every(Number.isFinite) ||
    reductionLimitDb < 0 ||
    reductionLimitDb > 12 ||
    Math.abs(gainDb) > 24 ||
    ceilingDbtp >= 0
  )
    throw new Error('INVALID_REQUEST: Invalid master PCM or settings.');
  const frames = input.length / channels;
  const envelope = new Float32Array(frames);
  const gain = 10 ** (gainDb / 20);
  const ceiling = 10 ** (ceilingDbtp / 20);
  const attack = 1 / (rate * 0.005);
  const release = Math.exp(-1 / (rate * 0.08));
  let ahead = 0;
  for (let frame = frames - 1; frame >= 0; frame--) {
    if ((frame & 65535) === 0) signal?.throwIfAborted();
    let peak = 0;
    for (let channel = 0; channel < channels; channel++)
      peak = Math.max(peak, Math.abs(input[frame * channels + channel]!));
    if (!Number.isFinite(peak)) throw new Error('Non-finite master PCM.');
    const required =
      peak * gain > ceiling ? 20 * Math.log10((peak * gain) / ceiling) : 0;
    ahead = Math.max(
      Math.min(required, reductionLimitDb),
      ahead - attack * reductionLimitDb,
    );
    envelope[frame] = ahead;
  }
  const samples = new Float32Array(input.length);
  let reduction = 0,
    maxReductionDb = 0;
  for (let frame = 0; frame < frames; frame++) {
    if ((frame & 65535) === 0) signal?.throwIfAborted();
    reduction = Math.min(
      reductionLimitDb,
      Math.max(envelope[frame]!, reduction * release),
    );
    maxReductionDb = Math.max(maxReductionDb, reduction);
    const scale = reduction ? 10 ** ((gainDb - reduction) / 20) : gain;
    for (let channel = 0; channel < channels; channel++) {
      const i = frame * channels + channel;
      samples[i] = input[i]! * scale;
    }
  }
  return { samples, maxReductionDb };
}

export interface MasterTrial<T> {
  pcm: MasterReading;
  decoded: MasterReading;
  delivery: T;
}

/** Each trial is rendered from the same immutable full-length premaster.
 * The caller meters the float render and its independently decoded encode.
 * Pinned settings always get exactly one trial, including after a codec change.
 */
export async function solveMaster<T>(
  input: Float32Array,
  rate: number,
  channels: number,
  target: MasterTarget,
  premasterSha256: string,
  premaster: MasterReading,
  verify: (samples: Float32Array, attempt: number) => Promise<MasterTrial<T>>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const pinned = target.resolved;
  if (
    !/^[a-f0-9]{64}$/.test(premasterSha256) ||
    (pinned && pinned.premasterSha256 !== premasterSha256)
  )
    throw Object.assign(
      new Error(
        'STALE_INPUT: Resolved settings belong to a different premaster.',
      ),
      { code: 'STALE_INPUT' },
    );
  if (
    pinned &&
    (!Number.isFinite(pinned.gainDb) ||
      Math.abs(pinned.gainDb) > target.maxGainDb ||
      !Number.isFinite(pinned.limiterCeilingDbtp) ||
      pinned.limiterCeilingDbtp < -20 ||
      pinned.limiterCeilingDbtp > target.truePeakDbtp)
  )
    throw new Error(
      'INVALID_REQUEST: Resolved master exceeds its gain or ceiling limits.',
    );
  const measurable =
    premaster.integratedLufs !== null && premaster.truePeakDbtp !== null;
  let ceiling = pinned?.limiterCeilingDbtp ?? target.truePeakDbtp;
  let gainDb = measurable
    ? (pinned?.gainDb ?? masterGain(target, premaster, ceiling))
    : 0;
  let reductionBudget = target.maxReductionDb;
  const trial = async (attempt: number) => {
    signal?.throwIfAborted();
    const rendered = renderMasterPcm(
      input,
      rate,
      channels,
      gainDb,
      ceiling,
      measurable ? target.maxReductionDb : 0,
      signal,
    );
    const { pcm, decoded, delivery } = await verify(rendered.samples, attempt);
    signal?.throwIfAborted();
    const evidence = assessMaster(
      target,
      premaster,
      pcm,
      decoded,
      rendered.maxReductionDb,
    );
    const resolved = { gainDb, limiterCeilingDbtp: ceiling, premasterSha256 };
    const report = { target, resolved, gainDb, ...evidence };
    const excess = Math.max(
      0,
      (pcm.truePeakDbtp ?? -Infinity) - target.truePeakDbtp,
      (decoded.truePeakDbtp ?? -Infinity) - target.truePeakDbtp,
    );
    const loss = Math.max(
      0,
      ...[pcm, decoded].map((m) =>
        premaster.loudnessRangeLu === null
          ? 0
          : m.loudnessRangeLu === null
            ? Infinity
            : premaster.loudnessRangeLu -
              m.loudnessRangeLu -
              target.maxLraLossLu,
      ),
    );
    const errors = [pcm, decoded].map((m) =>
      m.integratedLufs === null
        ? Infinity
        : target.integratedLufs - m.integratedLufs,
    );
    const score = [
      Number(evidence.outcome === 'unmeasurable'),
      Number(!!(pcm.clippedSamples || decoded.clippedSamples)),
      excess,
      loss,
      Math.max(...errors.map(Math.abs)),
      rendered.maxReductionDb,
    ];
    return { report, delivery, score, excess, loss, errors };
  };
  let current = await trial(0);
  let best = current;
  let attempts = 1;
  while (
    !pinned &&
    measurable &&
    attempts < 5 &&
    current.report.outcome === 'infeasible'
  ) {
    const { excess, loss, errors, report } = current;
    const previousGain = gainDb,
      previousCeiling = ceiling;
    if (loss > 0) reductionBudget = 0;
    if (
      excess > 0 ||
      report.pcm.clippedSamples ||
      report.decoded.clippedSamples
    ) {
      // Reserve the measured overshoot plus a small margin for the next AAC encode.
      const correction = Math.max(excess, 0.05) + 0.15;
      ceiling = Math.max(-20, ceiling - correction);
      gainDb -= correction;
    } else if (loss > 0) {
      gainDb = Math.min(gainDb, ceiling - premaster.truePeakDbtp!);
    } else {
      // Center the two loudness readings in the tolerance window.
      gainDb += (Math.min(...errors) + Math.max(...errors)) / 2;
    }
    gainDb = Math.max(
      -target.maxGainDb,
      Math.min(
        target.maxGainDb,
        gainDb,
        ceiling - premaster.truePeakDbtp! + reductionBudget,
      ),
    );
    if (Math.abs(previousGain - gainDb) < 1e-6 && previousCeiling === ceiling)
      break;
    current = await trial(attempts++);
    const difference = current.score.findIndex(
      (value, i) => value !== best.score[i],
    );
    if (
      current.report.outcome === 'met' ||
      (difference >= 0 && current.score[difference]! < best.score[difference]!)
    )
      best = current;
  }
  const { report, delivery } = best;
  const warnings =
    report.outcome === 'met'
      ? []
      : [
          report.outcome === 'unmeasurable'
            ? 'UNMEASURABLE'
            : 'INFEASIBLE_TARGET',
        ];
  return {
    delivery,
    report: {
      ...report,
      attempts,
      warnings,
      proposal: { ...target, resolved: report.resolved },
    },
  };
}

export function assessMaster(
  target: MasterTarget,
  premaster: MasterReading,
  pcm: MasterReading,
  decoded: MasterReading,
  maxReductionDb: number,
) {
  const compromises: string[] = [];
  const missing = [premaster, pcm, decoded].some(
    (m) =>
      !Number.isFinite(m.integratedLufs) || !Number.isFinite(m.truePeakDbtp),
  );
  if (
    !Number.isFinite(maxReductionDb) ||
    maxReductionDb < 0 ||
    [premaster, pcm, decoded].some(
      (m) =>
        !Number.isSafeInteger(m.clippedSamples) ||
        m.clippedSamples < 0 ||
        [m.loudnessRangeLu, m.crestFactorDb, m.samplePeakDbfs].some(
          (value) => value !== null && !Number.isFinite(value),
        ),
    )
  )
    throw new Error('INVALID_MEASUREMENT: Incomplete master evidence.');
  if (missing) compromises.push('UNMEASURABLE');
  if (maxReductionDb > target.maxReductionDb + 1e-6)
    compromises.push('REDUCTION_LIMIT');
  for (const [name, m] of [
    ['PCM', pcm],
    ['DECODED', decoded],
  ] as const) {
    if (m.clippedSamples) compromises.push(name + '_CLIPPING');
    if (m.truePeakDbtp !== null && m.truePeakDbtp > target.truePeakDbtp)
      compromises.push(name + '_PEAK');
    if (
      m.integratedLufs !== null &&
      Math.abs(m.integratedLufs - target.integratedLufs) >
        target.toleranceLu + 1e-9
    )
      compromises.push(name + '_LOUDNESS');
    if (
      premaster.loudnessRangeLu !== null &&
      (m.loudnessRangeLu === null ||
        premaster.loudnessRangeLu - m.loudnessRangeLu >
          target.maxLraLossLu + 1e-9)
    )
      compromises.push(name + '_LRA_LOSS');
  }
  return {
    outcome: missing
      ? ('unmeasurable' as const)
      : compromises.length
        ? ('infeasible' as const)
        : ('met' as const),
    compromises,
    premaster,
    pcm,
    decoded,
    maxReductionDb,
    headroomDb: decoded.truePeakDbtp === null ? null : -decoded.truePeakDbtp,
    codecDelta: masterCodecDelta(pcm, decoded),
  };
}

export function masterCodecDelta(pcm: MasterReading, decoded: MasterReading) {
  const delta = (a: number | null, b: number | null) =>
    a === null || b === null ? null : a - b;
  return {
    integratedLu: delta(decoded.integratedLufs, pcm.integratedLufs),
    truePeakDb: delta(decoded.truePeakDbtp, pcm.truePeakDbtp),
    loudnessRangeLu: delta(decoded.loudnessRangeLu, pcm.loudnessRangeLu),
    crestFactorDb: delta(decoded.crestFactorDb, pcm.crestFactorDb),
    samplePeakDb: delta(decoded.samplePeakDbfs, pcm.samplePeakDbfs),
    clippedSamples: decoded.clippedSamples - pcm.clippedSamples,
  };
}
