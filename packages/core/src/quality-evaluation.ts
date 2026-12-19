import type {
  EngineeringFinding,
  QualityEvaluation,
  QualityMetric,
  QualityRequest,
} from '@opencut/shared';
import { compareQualitySignal, inspectRoom } from '@opencut/media';

export type QualityWindow = {
  pcm: Float32Array;
  pictureSyncSamples: number | null;
  hasPicture: boolean;
};
type Reading = {
  integratedLufs: number | null;
  truePeakDbtp: number | null;
  loudnessRangeLu: number | null;
};
export type QualityPair = { baseline: QualityWindow; candidate: QualityWindow };
export const qualityVersion = 'quality-stereo-48k-1';

export const qualityUnits = {
  durationSamples: 'samples',
  pictureSyncSamples: 'samples',
  offsetSamples: 'samples',
  channelIntegrity: 'ratio',
  stereoCorrelation: 'ratio',
  clippedSamples: 'count',
  flatSamples: 'count',
  dynamics: 'dB',
  spectralLoss: 'dB',
  transientLoss: 'dB',
  worstActiveLoss: 'dB',
  lostActiveFraction: 'ratio',
  waveformResidual: 'ratio',
  distortionResidual: 'ratio',
  worstActiveResidual: 'ratio',
  maximumJump: 'ratio',
  worstTruthRegression: 'ratio',
  quietResidual: 'dBFS',
  truthError: 'ratio',
  speechIntelligibility: 'ratio',
  integratedLufs: 'LUFS',
  truePeakDbtp: 'dBTP',
  loudnessRangeLu: 'LU',
};
const descriptions: Record<keyof typeof qualityUnits, string> = {
  durationSamples: 'Decoded frame count per channel.',
  pictureSyncSamples:
    'Requires independently verified picture and audio timestamps.',
  offsetSamples:
    'Positive means late. Correlation below 0.55 or insufficient context is inconclusive.',
  channelIntegrity:
    'Binary channel presence, polarity, swap and stereo coherence checks need signal.',
  stereoCorrelation: 'Requires energy in both channels.',
  clippedSamples:
    'Absolute sample magnitude at least 0.99997 across both channels.',
  flatSamples:
    'Repeated nonzero samples can also occur in intentional waveforms.',
  dynamics: '95th minus 10th percentile block power requires ten blocks.',
  spectralLoss: 'Maximum absolute band change requires energy in both signals.',
  transientLoss:
    'Signed attack energy loss requires a fourfold block power rise.',
  worstActiveLoss:
    'Maximum attenuation in an active block. Requires active material.',
  lostActiveFraction:
    'Fraction of active blocks losing over 10 dB. Requires active material.',
  waveformResidual: 'Relative RMS change requires nonsilent signals.',
  distortionResidual:
    'Relative first-difference error requires time-varying audio.',
  worstActiveResidual: 'Largest active block RMS change requires active audio.',
  maximumJump:
    'Peak adjacent-sample change in full-scale units. Attacks can resemble clicks.',
  quietResidual:
    'Requires three nonsilent dry quiet blocks and 10 dB separation from active audio.',
  truthError:
    'Requires aligned nonsilent synthetic clean truth. Relative RMS waveform error.',
  worstTruthRegression:
    'Largest increase in normalized error over active 20 ms clean-reference windows. Requires aligned active synthetic truth.',
  speechIntelligibility:
    'No validated intelligibility estimator is available for arbitrary mixtures.',
  integratedLufs:
    'BS.1770 gated measurement requires at least 400 ms above gate.',
  truePeakDbtp: 'Oversampled peak estimate requires measurable signal.',
  loudnessRangeLu: 'EBU R128 requires three seconds of gated material.',
};
const relativeMetrics = new Set([
  'spectralLoss',
  'transientLoss',
  'worstActiveLoss',
  'lostActiveFraction',
  'waveformResidual',
  'distortionResidual',
  'worstActiveResidual',
  'maximumJump',
  'quietResidual',
  'truthError',
  'worstTruthRegression',
]);

export function emptyQuality(
  request: QualityRequest,
  evaluationId: string,
): QualityEvaluation {
  return {
    evaluationId,
    baselineId: request.baseline.id,
    candidateId: request.candidate.id,
    valid: false,
    improvement: 'unknown',
    metrics: [],
    conflicts: [],
    failures: [],
    limitations: [
      'Matched comparisons use whole-window RMS normalization. Absolute levels are measured separately.',
      'Waveform and first-difference residuals include intended processing. They cannot uniquely identify nonlinear distortion.',
      'Active 20 ms windows and attack energy are preservation proxies. Speech intelligibility and vocal identity require separate evidence.',
      'Alignment searches ±1024 samples. Periodic signals and silence can be ambiguous. No samples are shifted.',
      'Spectral change uses four overlapping bands. Quiet passages can include intended foreground content.',
    ],
  };
}

export async function evaluateQualityWindows(
  report: QualityEvaluation,
  request: QualityRequest,
  pcm: QualityPair,
  decoded: QualityPair | undefined,
  truth: Float32Array | undefined,
  startSample: number,
  endSample: number,
  findings: readonly EngineeringFinding[],
  meter: (samples: Float32Array) => Promise<Reading>,
  signal: AbortSignal,
  check: () => void,
) {
  const reject = (
    code: QualityEvaluation['failures'][number]['code'],
    message: string,
  ) => {
    report.failures.push({ code, message });
  };
  const conflict = (message: string) => {
    if (!report.conflicts.includes(message)) report.conflicts.push(message);
  };
  const count = endSample - startSample;
  const targets =
    request.findingIds?.map((id) => findings.find((f) => f.id === id)) ?? [];
  if (
    targets.some(
      (f) =>
        !f ||
        f.startSample < startSample ||
        f.endSample > endSample ||
        f.startSample >= f.endSample,
    )
  ) {
    reject(
      'STALE_INPUT',
      'A selected finding is absent from the current baseline analysis or outside the evaluated range.',
    );
    return report;
  }
  if (
    Boolean(request.baseline.delivery) !==
      Boolean(request.candidate.delivery) ||
    Boolean(request.candidate.delivery) !== Boolean(decoded)
  ) {
    reject(
      'PARTIAL_OUTPUT',
      'Both decoded deliveries are required when either delivery is supplied.',
    );
  }
  if (truth && truth.length !== count * 2)
    reject('PARTIAL_OUTPUT', 'Ground truth does not cover the exact scope.');
  const domains: Array<['pcm' | 'decoded', QualityPair]> = [['pcm', pcm]];
  if (decoded) domains.push(['decoded', decoded]);
  for (const [domain, pair] of domains) {
    for (const side of ['baseline', 'candidate'] as const) {
      const window = pair[side];
      if (window.pcm.length !== count * 2 || !count)
        reject(
          'PARTIAL_OUTPUT',
          `${domain} ${side} has ${window.pcm.length / 2} frames, expected ${count}.`,
        );
      if (window.hasPicture && window.pictureSyncSamples !== 0)
        reject(
          'SYNC_ERROR',
          `${domain} ${side} picture timing is missing or differs from the requested timeline.`,
        );
    }
    if (pair.baseline.hasPicture !== pair.candidate.hasPicture)
      reject('SYNC_ERROR', `${domain} picture coverage differs.`);
  }
  if (report.failures.length) return report;
  let supported = true,
    observed = false;
  for (const [domain, pair] of domains) {
    check();
    const a = pair.baseline.pcm,
      b = pair.candidate.pcm;
    const s = compareQualitySignal(a, b, truth, check);
    const matched = domain === 'pcm' ? 'matched' : domain;
    const record = (
      name: string,
      unit: string,
      base: number | null | undefined,
      next: number | null | undefined,
      direction: QualityMetric['direction'],
      uncertainty: string,
      confidence: number,
      target?: number,
      relative = false,
    ) => {
      const baseline =
        typeof base === 'number' && Number.isFinite(base) ? base : null;
      const candidate =
        typeof next === 'number' && Number.isFinite(next) ? next : null;
      const delta =
        baseline === null || candidate === null ? null : candidate - baseline;
      const metric: QualityMetric = {
        name,
        unit,
        domain: relative ? matched : domain,
        baseline,
        candidate,
        delta,
        direction,
        ...(target === undefined ? {} : { target }),
        uncertainty: (relative ? 'RMS matched. ' : '') + uncertainty,
        confidence: delta === null ? 0 : confidence,
        state: delta === null ? 'unknown' : 'measured',
        ...(delta === null ? { reason: uncertainty } : {}),
        methodVersion: qualityVersion,
      };
      report.metrics.push(metric);
    };
    const add = (
      name: keyof typeof descriptions,
      base: number | null | undefined,
      next: number | null | undefined,
      confidence: number,
      direction: QualityMetric['direction'] = 'lower',
      target?: number,
    ) =>
      record(
        name,
        qualityUnits[name],
        base,
        next,
        direction,
        descriptions[name],
        confidence,
        target,
        relativeMetrics.has(name),
      );
    add('durationSamples', a.length / 2, b.length / 2, 1, 'target', count);
    add(
      'pictureSyncSamples',
      pair.baseline.pictureSyncSamples,
      pair.candidate.pictureSyncSamples,
      1,
      'target',
      0,
    );
    add('offsetSamples', 0, s.offset, 0.8, 'target', 0);
    add(
      'channelIntegrity',
      1,
      s.channelFailure ? 0 : s.channel.every((v) => v === null) ? null : 1,
      0.75,
      'higher',
    );
    add(
      'stereoCorrelation',
      s.stereo[0],
      s.stereo[1],
      0.9,
      'target',
      s.stereo[0] ?? undefined,
    );
    add('clippedSamples', s.clips[0], s.clips[1], 1);
    add('flatSamples', s.flat[0], s.flat[1], 0.6);
    add(
      'dynamics',
      s.dynamics[0],
      s.dynamics[1],
      0.75,
      'target',
      s.dynamics[0] ?? undefined,
    );
    add('spectralLoss', 0, s.spectral, 0.7);
    add('transientLoss', 0, s.attackLoss, 0.6, 'target', 0);
    add('worstActiveLoss', 0, s.worstLoss, 0.8);
    add('lostActiveFraction', 0, s.lostFraction, 0.8);
    add('waveformResidual', 0, s.residual, 0.9);
    add('distortionResidual', 0, s.highResidual, 0.65);
    add('worstActiveResidual', 0, s.worstActiveResidual, 0.8);
    add('maximumJump', s.jump[0], s.jump[1], 0.6);
    add('quietResidual', s.quiet[0], s.quiet[1], 0.55);
    add('truthError', s.truthError[0], s.truthError[1], 0.95);
    add('worstTruthRegression', truth ? 0 : null, s.worstTruthRegression, 0.9);
    add('speechIntelligibility', null, null, 0, 'higher');
    const vocalScope = findings.some((f) =>
      f.entities.some(
        (entity) =>
          entity.kind === 'stem' && /vocal|voice|speech/i.test(entity.id),
      ),
    );
    if (vocalScope)
      report.limitations.push(
        `${domain} stem labels do not establish isolated vocal content. Use aligned isolated synthetic truth to assess waveform preservation.`,
      );
    const dry = await meter(a);
    check();
    const wet = await meter(b);
    check();
    add(
      'integratedLufs',
      dry.integratedLufs,
      wet.integratedLufs,
      0.95,
      'target',
      dry.integratedLufs ?? undefined,
    );
    add('truePeakDbtp', dry.truePeakDbtp, wet.truePeakDbtp, 0.95);
    add(
      'loudnessRangeLu',
      dry.loudnessRangeLu,
      wet.loudnessRangeLu,
      0.9,
      'target',
      dry.loudnessRangeLu ?? undefined,
    );
    if (s.offset !== null && s.offset !== 0)
      reject('MISALIGNED', `${domain} offset is ${s.offset} samples.`);
    if (s.channelFailure)
      reject(
        'LAYOUT_MISMATCH',
        `${domain} channel content or polarity changed.`,
      );
    if (s.offset === null && !s.gainOnly)
      reject('MISALIGNED', `${domain} alignment cannot be established.`);
    if (s.gainOnly || (s.residual ?? 0) < 0.001)
      conflict(`${domain} has no material change after gain matching.`);
    if (
      (s.clips[1] ?? 0) > (s.clips[0] ?? 0) ||
      (s.flat[1] ?? 0) > (s.flat[0] ?? 0) + 2
    )
      conflict(`${domain} introduced clipping or plateaus.`);
    if (
      wet.truePeakDbtp !== null &&
      wet.truePeakDbtp > Math.max(0, dry.truePeakDbtp ?? 0) + 0.05
    )
      conflict(`${domain} introduced true peak overshoot.`);
    if (
      (s.spectral ?? Infinity) > 4 ||
      Math.abs(s.attackLoss ?? 0) > 3 ||
      (s.worstLoss ?? Infinity) > 4 ||
      (s.lostFraction ?? 1) > 0
    )
      conflict(
        `${domain} spectral, attack or active content preservation failed.`,
      );
    if (
      (s.worstActiveResidual ?? Infinity) > 0.35 ||
      (s.residual ?? Infinity) > 0.25 ||
      (s.highResidual ?? Infinity) > 0.65 ||
      s.jump[1]! > s.jump[0]! * 1.5 + 0.01
    )
      conflict(`${domain} excessive waveform change or discontinuity.`);
    if (
      s.dynamics[0] != null &&
      s.dynamics[1] != null &&
      s.dynamics[0] - s.dynamics[1] > 4
    )
      conflict(`${domain} reduced dynamic contrast.`);
    const before = s.truthError[0],
      after = s.truthError[1];
    const cleanGain =
      before != null &&
      after != null &&
      before - after > Math.max(0.001, before * 0.05);
    if (truth && (!cleanGain || (s.worstTruthRegression ?? Infinity) > 0.03))
      conflict(
        `${domain} clean reference improvement is absent or locally contradicted.`,
      );
    let improved = targets.length === 0 && cleanGain;
    let missing = false;
    for (const finding of targets) {
      if (!finding) continue;
      check();
      const lo = (finding.startSample - startSample) * 2,
        hi = (finding.endSample - startSample) * 2;
      const left = a.subarray(lo, hi),
        right = b.subarray(lo, hi);
      let baseline: number | null = null,
        candidate: number | null = null,
        unit = 'ratio',
        margin = 0.001;
      let method =
        'No independent residual estimator for this finding without aligned clean truth.';
      if (truth) {
        const local = compareQualitySignal(
          left,
          right,
          truth.subarray(lo, hi),
          check,
        );
        baseline = local.truthError[0] ?? null;
        candidate = local.truthError[1] ?? null;
        method =
          'Finding-window normalized clean-reference error. Silent truth cannot establish preservation.';
      } else if (finding.category === 'echo' || finding.category === 'reverb') {
        const echo = finding.category === 'echo';
        const room = (samples: Float32Array) => {
          const r = inspectRoom(
            samples,
            echo ? { type: 'echo-reduction' } : { type: 'dereverb' },
            finding.startSample,
            finding.category,
            true,
            signal,
          ).report;
          return r.reason === 'INSUFFICIENT_CONTEXT'
            ? null
            : echo
              ? r.delayedCorrelationBefore
              : r.lateToEarlyBeforeDb;
        };
        baseline = room(left);
        candidate = room(right);
        unit = echo ? 'ratio' : 'dB';
        margin = echo ? 0.05 : 1;
        method = echo
          ? 'Delayed correlation can include rhythmic repetitions.'
          : 'Late-to-early energy can include sustained notes.';
      } else if (finding.category === 'clipping') {
        const plateaus = (x: Float32Array) => {
          let n = 0;
          for (let i = 4; i < x.length; i++) {
            if (!(i % 65536)) check();
            if (
              Math.abs(x[i]!) > 1e-5 &&
              x[i] === x[i - 2] &&
              x[i] === x[i - 4]
            )
              n++;
          }
          return n;
        };
        baseline = plateaus(left);
        candidate = plateaus(right);
        unit = 'count';
        margin = 0;
        method =
          'Flat runs in the selected interval. Gain reduction alone leaves runs intact.';
      } else if (finding.category === 'noise') {
        const relativePower = (x: Float32Array) => {
          let total = 0,
            local = 0;
          for (let i = 0; i < x.length; i++) {
            if (!(i % 65536)) check();
            const p = x[i]! ** 2;
            total += p;
            if (i >= lo && i < hi) local += p;
          }
          return total
            ? 10 *
                Math.log10(
                  Math.max(1e-15, ((local / total) * x.length) / (hi - lo)),
                )
            : null;
        };
        baseline = relativePower(a);
        candidate = relativePower(b);
        unit = 'dB';
        margin = 1;
        method =
          'Finding power relative to scope power. Foreground attenuation can mimic noise suppression.';
      }
      record(
        `targetResidual.${finding.id}`,
        unit,
        baseline,
        candidate,
        'lower',
        method,
        0.65,
        undefined,
        true,
      );
      if (baseline === null || candidate === null) missing = true;
      else {
        observed = true;
        if (baseline - candidate > margin) improved = true;
        else conflict(`${domain} lacks reduction for ${finding.id}.`);
      }
    }
    if (before != null && after != null) observed = true;
    if (!truth && !targets.length)
      report.limitations.push(
        `${domain} has no selected finding or clean reference.`,
      );
    if (
      missing ||
      !improved ||
      s.offset !== 0 ||
      s.zeroLagCorrelation === null ||
      s.zeroLagCorrelation < 0.96 ||
      wet.integratedLufs === null ||
      wet.truePeakDbtp === null
    )
      supported = false;
    if (!truth && improved) {
      const independent =
        targets.some(
          (f) =>
            f?.category === 'noise' &&
            s.quiet[0] != null &&
            s.quiet[1] != null &&
            s.quiet[0] - s.quiet[1] > 1,
        ) ||
        targets.some(
          (f) =>
            f?.category === 'clipping' &&
            s.clips[0]! > s.clips[1]! &&
            s.flat[0]! > s.flat[1]!,
        );
      if (!independent) {
        supported = false;
        report.limitations.push(
          `${domain} lacks corroborating targeted evidence.`,
        );
      }
    }
    if (domain === 'decoded') {
      for (const side of ['baseline', 'candidate'] as const) {
        const transfer = compareQualitySignal(
          pcm[side].pcm,
          pair[side].pcm,
          undefined,
          check,
        );
        if (transfer.offset !== 0)
          reject(
            'MISALIGNED',
            `${side} decoded delivery is not aligned to PCM.`,
          );
        if (transfer.channelFailure)
          reject(
            'LAYOUT_MISMATCH',
            `${side} delivery channel content differs from PCM.`,
          );
        if (
          (transfer.residual ?? Infinity) > 0.25 ||
          (transfer.worstLoss ?? Infinity) > 6
        )
          reject(
            'CORRUPT_OUTPUT',
            `${side} delivery differs materially from PCM.`,
          );
        report.limitations.push(
          `${side} decoded versus PCM matched RMS residual ${transfer.residual ?? 'unavailable'}.`,
        );
      }
    }
  }
  for (const rule of request.constraints ?? []) {
    const values = report.metrics.filter(
      (m) => m.name === rule.metric && m.unit === rule.unit,
    );
    if (
      !values.length ||
      values.some(
        (m) =>
          m.state !== 'measured' ||
          m.candidate === null ||
          !(rule.operator === 'lte'
            ? m.candidate <= rule.value
            : rule.operator === 'gte'
              ? m.candidate >= rule.value
              : m.candidate === rule.value),
      )
    ) {
      reject(
        'CONSTRAINT_FAILED',
        `Cannot establish ${rule.metric} ${rule.operator} ${rule.value} ${rule.unit} in all applicable domains.`,
      );
    }
  }
  check();
  report.valid = report.failures.length === 0;
  report.improvement =
    !report.valid || report.conflicts.length
      ? 'unsupported'
      : supported
        ? 'supported'
        : observed
          ? 'unsupported'
          : 'unknown';
  return report;
}
