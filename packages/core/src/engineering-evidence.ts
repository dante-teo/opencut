import { inspectRoom, roomVersion } from '@opencut/media';
import { createHash } from 'node:crypto';
import type {
  EngineeringAnalysis,
  EngineeringCategory,
  EngineeringCoverage,
  EngineeringFinding,
  EngineeringInterval,
  EngineeringMetric,
} from '@opencut/shared';

export const engineeringVersion = 'engineering-4';

// Metric order is part of the serialized finding ID.
function metric(
  method: Pick<EngineeringMetric, 'method' | 'methodVersion' | 'uncertainty'>,
  name: string,
  unit: EngineeringMetric['unit'],
  ...reading: [value: number] | [value: number | null, reason: string]
): EngineeringMetric {
  const [value, reason] = reading;
  return value === null
    ? { ...method, name, unit, value, reason: reason! }
    : { ...method, name, unit, value };
}

export function measureEngineeringNoise(
  blocks: readonly { sample: number; rmsDbfs: number; detail: number }[],
  scope: EngineeringInterval,
  evidence: ReturnType<typeof engineeringEvidence>,
  signal: AbortSignal,
  pcm?: Float32Array,
) {
  const method = {
    method: 'enhancement-block-energy',
    methodVersion: 'enhance-48k-noise-v2',
    uncertainty:
      '100 ms stereo RMS and first-difference energy with a sinusoidal predictability check when PCM is available. Broadband music and fricatives can resemble noise.',
  };
  if (pcm && pcm.length !== (scope.endSample - scope.startSample) * 2)
    throw new Error('Incomplete noise analysis PCM.');
  const complete = blocks.filter(
    (block) => block.sample + 4800 <= scope.endSample,
  );
  if (complete.length < 3) {
    evidence.cover(
      'noise',
      'unavailable',
      'At least three complete 100 ms blocks are needed to assess persistent noise.',
    );
    return;
  }
  const broadband = complete.map((block) => {
    signal.throwIfAborted();
    if (block.rmsDbfs < -75 || block.detail < 0.12) return false;
    const range = { startSample: block.sample, endSample: block.sample + 4800 };
    if (pcm) {
      // A sinusoid satisfies x[n-1] + x[n+1] = 2 cos(w) x[n].
      // Reject highly predictable tonal runs before inferring broadband noise.
      const from = (range.startSample - scope.startSample) * 2;
      const to = (range.endSample - scope.startSample) * 2;
      let totalPower = 0,
        residualPower = 0;
      for (let channel = 0; channel < 2; channel++) {
        let power = 0,
          cross = 0,
          adjacentPower = 0;
        for (let j = from + 2 + channel; j < to - 2; j += 2) {
          if (((j - channel) & 16383) === 0) signal.throwIfAborted();
          const x = pcm[j]!;
          const adjacent = pcm[j - 2]! + pcm[j + 2]!;
          power += x * x;
          cross += x * adjacent;
          adjacentPower += adjacent * adjacent;
        }
        if (power > 0) {
          totalPower += power;
          residualPower += Math.max(0, adjacentPower - (cross * cross) / power);
        }
      }
      if (totalPower === 0 || residualPower < 0.01 * totalPower) return false;
    }
    return true;
  });
  let runs = 0;
  for (let i = 0; i < complete.length;) {
    signal.throwIfAborted();
    const first = complete[i++]!;
    if (!broadband[i - 1]) continue;
    let level = first.rmsDbfs,
      detail = first.detail,
      count = 1;
    while (i < complete.length) {
      const next = complete[i]!;
      if (
        !broadband[i] ||
        next.sample !== first.sample + count * 4800 ||
        Math.abs(next.rmsDbfs - level / count) > 3
      )
        break;
      level += next.rmsDbfs;
      detail += next.detail;
      count++;
      i++;
    }
    if (count < 3) continue;
    const range = {
      startSample: first.sample,
      endSample: first.sample + count * 4800,
    };
    runs++;
    evidence.measure(
      'noise',
      range,
      [
        {
          ...method,
          name: 'meanBlockRmsDbfs',
          value: level / count,
          unit: 'dBFS',
        },
        {
          ...method,
          name: 'differencePowerRatio',
          value: detail / count,
          unit: 'ratio',
        },
      ],
      [method.uncertainty],
      'Compare the steady high-frequency energy with adjacent pauses.',
      level / count > -65 && detail / count > 0.25
        ? {
            confidence: 0.65,
            suggestion:
              'Investigate persistent broadband noise in this interval.',
            limitations: [
              'The measurement cannot isolate background sound from the foreground.',
            ],
          }
        : undefined,
    );
  }
  evidence.measure(
    'noise',
    scope,
    [{ ...method, name: 'steadyBroadbandRuns', value: runs, unit: 'count' }],
    [
      'Runs require three complete blocks. Low-frequency hum and noise under changing foreground audio may be missed.',
    ],
    'Inspect quiet passages for a persistent noise floor.',
  );
  evidence.cover('noise', 'measured');
}
export function measureEngineeringDelivery(
  reading: {
    integratedLufs: number | null;
    truePeakDbtp: number | null;
    loudnessRangeLu: number | null;
    samplePeakDbfs: number | null;
  },
  target:
    | {
        integratedLufs: number;
        truePeakDbtp: number;
        toleranceLu?: number | undefined;
      }
    | undefined,
  scope: EngineeringInterval,
  evidence: ReturnType<typeof engineeringEvidence>,
) {
  const method = {
    method: 'BS.1770 / EBU R128',
    methodVersion: 'master-pcm-48k-v1',
    uncertainty:
      'Selected stereo PCM only. Encoding may change peaks and loudness.',
  };
  const metrics: EngineeringMetric[] = [];
  for (const [name, unit, value, reason] of [
    [
      'integratedLufs',
      'LUFS',
      reading.integratedLufs,
      'Requires at least 400 ms of signal above the loudness gate.',
    ],
    ['truePeakDbtp', 'dBTP', reading.truePeakDbtp, 'No measurable true peak.'],
    [
      'loudnessRangeLu',
      'LU',
      reading.loudnessRangeLu,
      'Requires at least three seconds of gated programme material.',
    ],
  ] as const)
    metrics.push(metric(method, name, unit, value, reason));
  const delta =
    target && reading.integratedLufs !== null
      ? reading.integratedLufs - target.integratedLufs
      : null;
  const ceiling = target?.truePeakDbtp ?? 0;
  if (delta !== null)
    metrics.push(metric(method, 'loudnessErrorLu', 'LU', delta));
  if (reading.truePeakDbtp !== null)
    metrics.push(
      metric(method, 'peakHeadroomDb', 'dB', ceiling - reading.truePeakDbtp),
    );
  const concerns: string[] = [];
  if (delta !== null && Math.abs(delta) > (target?.toleranceLu ?? 0.5))
    concerns.push('integrated loudness outside target tolerance');
  if (reading.truePeakDbtp !== null && reading.truePeakDbtp > ceiling)
    concerns.push('true peak above ' + ceiling + ' dBTP');
  evidence.measure(
    'delivery',
    scope,
    metrics,
    [
      method.uncertainty,
      ...(target
        ? []
        : [
            'No loudness target supplied. Peak headroom is relative to digital full scale.',
          ]),
    ],
    'Verify the encoded delivery separately.',
    concerns.length
      ? {
          confidence: 0.98,
          suggestion: 'Investigate ' + concerns.join(' and ') + '.',
          limitations: [
            'Range loudness can differ from whole-programme loudness.',
          ],
        }
      : undefined,
  );
  if (reading.samplePeakDbfs === null)
    evidence.cover(
      'delivery',
      'inapplicable',
      'Silent PCM has no finite delivery level.',
    );
  else if (reading.truePeakDbtp === null || reading.integratedLufs === null)
    evidence.cover(
      'delivery',
      'partial',
      'A required delivery level could not be measured.',
    );
  else evidence.cover('delivery', 'measured');
}

export function measureEngineeringRoom(
  category: 'echo' | 'reverb',
  pcm: Float32Array,
  { startSample, endSample }: EngineeringInterval,
  evidence: ReturnType<typeof engineeringEvidence>,
  signal: AbortSignal,
  checkTime: (message: string) => void,
) {
  const sampleCount = endSample - startSample;
  const echo = category === 'echo';
  let insufficient = 0;
  const blocks = Math.ceil(sampleCount / 120000);
  for (let block = 0; block < blocks; block++) {
    checkTime('Room analysis time budget exhausted.');
    const from = Math.floor((block * sampleCount) / blocks);
    const to = Math.floor(((block + 1) * sampleCount) / blocks);
    const range = {
      startSample: startSample + from,
      endSample: startSample + to,
    };
    const report = inspectRoom(
      pcm.subarray(from * 2, to * 2),
      echo ? { type: 'echo-reduction' } : { type: 'dereverb' },
      range.startSample,
      category,
      true,
      signal,
    ).report;
    const method = {
      method: echo ? 'delayed-correlation' : 'late-to-early-energy',
      methodVersion: roomVersion,
      uncertainty: report.reason,
    };
    const value = echo
      ? report.delayedCorrelationBefore
      : report.lateToEarlyBeforeDb;
    const metrics: EngineeringMetric[] = [
      metric(
        method,
        echo ? 'delayedCorrelation' : 'lateToEarlyDb',
        echo ? 'ratio' : 'dB',
        value,
        report.reason,
      ),
    ];
    if (echo)
      for (const delay of report.estimatedDelaysMs)
        metrics.push(metric(method, 'delayMs', 'ms', delay));
    if (report.reason === 'INSUFFICIENT_CONTEXT') insufficient++;
    evidence.measure(
      category,
      range,
      metrics,
      [
        ...report.limitations,
        'Window boundaries can separate a sound from its decay.',
      ],
      echo
        ? 'Compare repeated transients at the estimated lag.'
        : 'Inspect energy following isolated attacks.',
      report.confidence >= 0.45 && value !== null
        ? {
            confidence: report.confidence,
            suggestion: echo
              ? 'Investigate a distinct delayed copy and check for intentional repeats.'
              : 'Investigate diffuse room decay after attacks.',
            limitations: [
              echo
                ? 'Rhythmic repeats can resemble an echo.'
                : 'Sustained notes can resemble decay.',
            ],
          }
        : undefined,
    );
  }
  if (insufficient)
    evidence.cover(
      category,
      insufficient === blocks ? 'unavailable' : 'partial',
      'Insufficient room analysis context.',
    );
  else evidence.cover(category, 'measured');
}

export function measureEngineeringPitch(
  frames: readonly {
    startSample: number;
    endSample: number;
    f0Hz: number | null;
    midi: number | null;
    confidence: number;
  }[],
  notes: readonly number[],
  version: string,
  scope: EngineeringInterval,
  evidence: ReturnType<typeof engineeringEvidence>,
  signal: AbortSignal,
) {
  const method = {
    method: 'voiced-fundamental',
    methodVersion: version,
    uncertainty:
      'Monophonic estimate at A4 = 440 Hz. Polyphony and octave errors can obscure the intended note.',
  };
  let voiced = 0;
  for (let i = 0; i < frames.length;) {
    signal.throwIfAborted();
    const first = frames[i++]!;
    if (first.midi === null || first.f0Hz === null || first.confidence < 0.7)
      continue;
    const nearest = (midi: number) =>
      notes.reduce((best, note) =>
        Math.abs(note - midi) < Math.abs(best - midi) ? note : best,
      );
    const target = notes.length ? nearest(first.midi) : null;
    const direction = (midi: number) =>
      target === null || Math.abs(midi - target) < 0.35
        ? 0
        : Math.sign(midi - target);
    const sign = direction(first.midi);
    let endSample = first.endSample,
      count = 1,
      hz = first.f0Hz,
      midi = first.midi,
      confidence = first.confidence;
    while (i < frames.length) {
      const next = frames[i]!;
      if (
        next.startSample !== endSample ||
        next.midi === null ||
        next.f0Hz === null ||
        next.confidence < 0.7 ||
        direction(next.midi) !== sign ||
        (target !== null && nearest(next.midi) !== target) ||
        Math.abs(next.midi - first.midi) > 0.5
      )
        break;
      endSample = next.endSample;
      hz += next.f0Hz;
      midi += next.midi;
      confidence += next.confidence;
      count++;
      i++;
    }
    voiced += count;
    const metrics: EngineeringMetric[] = [
      metric(method, 'meanF0Hz', 'Hz', hz / count),
      metric(method, 'trackingConfidence', 'ratio', confidence / count),
    ];
    if (target !== null)
      metrics.push(
        metric(method, 'targetHz', 'Hz', 440 * 2 ** ((target - 69) / 12)),
        metric(
          method,
          'deviationCents',
          'cents',
          100 * (midi / count - target),
        ),
      );
    evidence.measure(
      'pitch',
      { startSample: first.startSample, endSample },
      metrics,
      [
        method.uncertainty,
        ...(target === null ? ['No note target supplied.'] : []),
      ],
      'Compare the tracked fundamental with the intended melody.',
      sign && endSample - first.startSample >= 3840
        ? {
            confidence: Math.min(0.85, confidence / count),
            limitations: [
              'Vibrato, slides and expressive tuning may be intentional.',
            ],
            suggestion:
              'Investigate sustained deviation from the selected pitch target.',
          }
        : undefined,
    );
  }
  if (!voiced)
    evidence.measure(
      'pitch',
      scope,
      [metric(method, 'meanF0Hz', 'Hz', null, 'No confidently voiced frames.')],
      [method.uncertainty],
      'Inspect an isolated voiced interval.',
    );
  evidence.cover(
    'pitch',
    voiced ? 'measured' : 'inapplicable',
    voiced ? undefined : 'No confidently voiced frames.',
  );
}

export function measureEngineeringRoles(
  category: 'balance' | 'masking',
  voice: Float32Array,
  bed: Float32Array,
  scope: EngineeringInterval,
  evidence: ReturnType<typeof engineeringEvidence>,
  signal: AbortSignal,
) {
  const frames = scope.endSample - scope.startSample;
  if (voice.length !== frames * 2 || bed.length !== voice.length)
    throw new Error('Incomplete aligned role PCM.');
  const method = {
    method: 'aligned-role-energy',
    methodVersion: '1',
    uncertainty:
      'Direct stereo routes before shared buses and mastering. Spectral overlap is a masking risk estimate.',
  };
  const bands = (pcm: Float32Array, start: number, end: number) => {
    const power = [0, 0, 0, 0];
    for (let channel = 0; channel < 2; channel++) {
      let low = 0,
        mid = 0,
        high = 0,
        top = 0;
      for (let i = start * 2 + channel; i < end * 2; i += 2) {
        const value = pcm[i]!;
        if (!Number.isFinite(value)) throw new Error('Invalid role PCM.');
        low += 0.03851 * (value - low);
        mid += 0.12269 * (value - mid);
        high += 0.23033 * (value - high);
        top += 0.4803 * (value - top);
        power[0]! += value * value;
        power[1]! += (mid - low) ** 2;
        power[2]! += (high - mid) ** 2;
        power[3]! += (top - high) ** 2;
      }
    }
    return power.map((p) => p / (2 * (end - start)));
  };
  let overlap = 0;
  for (let start = 0; start < frames; start += 24000) {
    signal.throwIfAborted();
    const end = Math.min(frames, start + 24000);
    const v = bands(voice, start, end),
      b = bands(bed, start, end);
    if (Math.min(v[0]!, b[0]!) < 10 ** -5.2) continue;
    overlap++;
    const difference = 10 * Math.log10(v[0]! / b[0]!);
    const metrics: EngineeringMetric[] = [
      metric(method, 'vocalMinusBedDb', 'dB', difference),
      metric(method, 'vocalRmsDbfs', 'dBFS', 10 * Math.log10(v[0]!)),
      metric(method, 'bedRmsDbfs', 'dBFS', 10 * Math.log10(b[0]!)),
    ];
    let risk = Math.abs(difference) > 9;
    if (category === 'masking') {
      let shared = 0,
        total = 0;
      for (let j = 1; j <= 3; j++) {
        total += v[j]!;
        shared += Math.min(v[j]!, b[j]!);
      }
      const ratio = total > 0 ? shared / total : null;
      metrics.push(
        metric(
          method,
          'sharedPresenceEnergy',
          'ratio',
          ratio,
          'No vocal presence-band energy.',
        ),
      );
      risk =
        ratio !== null &&
        ratio > 0.8 &&
        difference < -3 &&
        total > v[0]! * 0.01;
    }
    evidence.measure(
      category,
      {
        startSample: scope.startSample + start,
        endSample: scope.startSample + end,
      },
      metrics,
      [
        method.uncertainty,
        '500 ms windows can include alternating sounds. Presence uses three overlapping first-order bands between 300 Hz and 5 kHz.',
      ],
      'Compare the aligned vocal and accompaniment routes.',
      risk && end - start >= 4800
        ? {
            confidence: category === 'balance' ? 0.7 : 0.55,
            limitations: [
              'Arrangement and artistic intent determine acceptable separation.',
            ],
            suggestion:
              category === 'masking'
                ? 'Investigate accompaniment competing with vocal presence.'
                : 'Check the level difference between vocal and accompaniment.',
          }
        : undefined,
    );
  }
  evidence.cover(
    category,
    overlap ? 'measured' : 'inapplicable',
    overlap ? undefined : 'No window with both roles above -52 dBFS.',
  );
}

const digest = (data: unknown) =>
  createHash('sha256').update(JSON.stringify(data)).digest('hex');
const cache = new Map<string, EngineeringAnalysis>();
let cachedBytes = 0;
const maxCacheBytes = 4 * 1024 * 1024;

export function engineeringKey(upstreamDigest: string, pcm: Float32Array) {
  return digest([
    engineeringVersion,
    upstreamDigest,
    createHash('sha256').update(pcm).digest('hex'),
  ]);
}

export function cachedEngineering(key: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const hit = cache.get(key);
  return hit ? structuredClone(hit) : undefined;
}

export function rememberEngineering(
  report: EngineeringAnalysis,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (
    !report.analysisId ||
    !report.coverage.length ||
    report.coverage.some(
      (item) => item.state === 'partial' || item.state === 'unavailable',
    ) ||
    cache.has(report.cacheKey)
  )
    return;
  const bytes = Buffer.byteLength(JSON.stringify(report));
  if (bytes > maxCacheBytes) return;
  while (
    cache.size &&
    (cache.size >= 8 || cachedBytes + bytes > maxCacheBytes)
  ) {
    const first = cache.entries().next().value!;
    cachedBytes -= Buffer.byteLength(JSON.stringify(first[1]));
    cache.delete(first[0]);
  }
  cache.set(report.cacheKey, structuredClone(report));
  cachedBytes += bytes;
}

type Location = Pick<EngineeringFinding, 'entities' | 'sourceRanges'>;
export function engineeringEvidence(
  cacheKey: string,
  scope: EngineeringInterval,
  requested: readonly EngineeringCategory[],
  locate: (range: EngineeringInterval) => Location,
) {
  const findings: EngineeringFinding[] = [];
  const coverage = new Map<EngineeringCategory, EngineeringCoverage>();
  const ids = new Set<string>();
  function cover(
    category: EngineeringCategory,
    state: EngineeringCoverage['state'],
    reason?: string,
  ) {
    if (!requested.includes(category))
      throw new Error('Unexpected analysis category.');
    const previous = coverage.get(category);
    if (
      previous &&
      (previous.state === 'partial' || previous.state === 'unavailable') &&
      (state === 'measured' || state === 'inapplicable')
    )
      return;
    coverage.set(category, { category, state, ...(reason && { reason }) });
  }
  function measure(
    category: EngineeringCategory,
    range: EngineeringInterval,
    metrics: EngineeringMetric[],
    limitations: string[],
    suggestion: string,
    inference?: {
      confidence: number;
      suggestion: string;
      limitations: string[];
    },
  ) {
    const { startSample, endSample } = range;
    if (
      !requested.includes(category) ||
      !Number.isSafeInteger(startSample) ||
      !Number.isSafeInteger(endSample) ||
      startSample < scope.startSample ||
      endSample > scope.endSample ||
      endSample <= startSample
    )
      throw new Error('INVALID_RANGE: Finding outside analysis scope.');
    if (
      !metrics.length ||
      metrics.some((metric) =>
        metric.value === null
          ? !metric.reason?.trim()
          : !Number.isFinite(metric.value),
      )
    )
      throw new Error('Invalid engineering measurement.');
    if (
      inference &&
      (!Number.isFinite(inference.confidence) ||
        inference.confidence < 0 ||
        inference.confidence > 1 ||
        metrics.every((metric) => metric.value === null))
    )
      throw new Error('Unsupported engineering inference.');
    const location = locate({ startSample, endSample });
    const common = { category, startSample, endSample, ...location, metrics };
    const id = digest([cacheKey, 'measured', common]);
    if (ids.has(id)) return id;
    if (findings.length + (inference ? 2 : 1) > 8192)
      throw new Error('BUDGET: Engineering finding limit exceeded.');
    ids.add(id);
    findings.push({
      ...common,
      id,
      evidence: 'measured',
      confidence: metrics.every((metric) => metric.value === null) ? 0 : 1,
      limitations,
      suggestion,
    });
    if (inference)
      findings.push({
        ...common,
        id: digest([id, 'inferred', engineeringVersion]),
        evidence: 'inferred',
        evidenceIds: [id],
        confidence: inference.confidence,
        limitations: [...limitations, ...inference.limitations],
        suggestion: inference.suggestion,
      });
    return id;
  }
  function finish(signal?: AbortSignal): EngineeringAnalysis {
    const entries = requested.map((category) => {
      const entry = coverage.get(category);
      if (signal?.aborted && entry?.state !== 'inapplicable')
        return {
          category,
          state: 'partial' as const,
          reason: 'Analysis was interrupted before finalization.',
        };
      return (
        entry ?? {
          category,
          state: 'unavailable' as const,
          reason: 'Measurement did not complete.',
        }
      );
    });
    const complete =
      entries.length > 0 &&
      entries.every(
        (entry) => entry.state === 'measured' || entry.state === 'inapplicable',
      );
    const ordered = [...findings].sort(
      (a, b) =>
        a.startSample - b.startSample ||
        a.endSample - b.endSample ||
        Number(a.evidence === 'inferred') - Number(b.evidence === 'inferred') ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return {
      cacheKey,
      analysisId: complete ? digest([cacheKey, entries, ordered]) : null,
      coverage: entries,
      findings: ordered,
    };
  }
  return { measure, cover, finish };
}

// A gain change can move an already clipped waveform below full scale.
// Require a sustained flat extremum with steep, opposing shoulders. A flat
// DC offset, a square-wave step and a rounded sinusoidal peak are weak evidence.
function measureAttenuatedPlateaus(
  pcm: Float32Array,
  scope: EngineeringInterval,
  evidence: ReturnType<typeof engineeringEvidence>,
  signal: AbortSignal,
) {
  const frames = pcm.length / 2;
  const method = {
    method: 'bounded-flat-extremum',
    methodVersion: '1',
    uncertainty:
      'Four or more near-identical samples bounded by two inward slopes. Gain changes can obscure the original clipping threshold.',
  };
  for (let channel = 0; channel < 2; channel++) {
    const at = (frame: number) => pcm[2 * frame + channel]!;
    let first = 1;
    while (first + 4 < frames) {
      if ((first & 4095) === 0) signal.throwIfAborted();
      const value = at(first);
      const magnitude = Math.abs(value);
      const sign = Math.sign(value);
      const tolerance = Math.max(1e-7, magnitude * 0.00001);
      const shoulder = Math.max(0.0001, magnitude * 0.001);
      const before = sign * at(first - 1);
      if (
        magnitude < 0.01 ||
        magnitude >= 32767 / 32768 ||
        before < 0 ||
        magnitude - before < shoulder
      ) {
        first++;
        continue;
      }
      let end = first + 1;
      while (end < frames && Math.abs(at(end) - value) <= tolerance) {
        if ((end & 4095) === 0) signal.throwIfAborted();
        end++;
      }
      if (end - first >= 4 && end < frames) {
        const after = sign * at(end);
        if (after >= 0 && magnitude - after >= shoulder) {
          evidence.measure(
            'clipping',
            {
              startSample: scope.startSample + first,
              endSample: scope.startSample + end,
            },
            [
              {
                ...method,
                name: 'flatTopFrames',
                value: end - first,
                unit: 'samples',
              },
              {
                ...method,
                name: 'plateauDbfs',
                value: 20 * Math.log10(magnitude),
                unit: 'dBFS',
              },
              {
                ...method,
                name: 'channelIndex',
                value: channel,
                unit: 'count',
              },
            ],
            [
              'Channel indices are zero-based. The original peak height is unknown.',
            ],
            'Inspect the flat extremum against the original recording.',
            {
              confidence: 0.6,
              limitations: [
                'Hard limiting, synthesized waveforms and intentional edits can produce similar plateaus.',
              ],
              suggestion:
                'Investigate possible clipping upstream of attenuation before attempting reconstruction.',
            },
          );
        }
      }
      first = end;
    }
  }
}

export function measureEngineeringClipping(
  pcm: Float32Array,
  scope: EngineeringInterval,
  evidence: ReturnType<typeof engineeringEvidence>,
  signal: AbortSignal,
) {
  const frames = scope.endSample - scope.startSample;
  if (frames <= 0 || pcm.length !== frames * 2)
    throw new Error('INVALID_RANGE: Expected exact stereo analysis PCM.');
  const method = {
    method: 'stereo-full-scale-runs',
    methodVersion: '2',
    uncertainty:
      'Sample-domain thresholds cannot establish where overload occurred.',
  };
  let count = 0;
  let first = -1;
  let peak = 0;
  let channelMask = 0;
  for (let i = 0; i <= frames; i++) {
    if ((i & 16383) === 0) signal.throwIfAborted();
    const left = i === frames ? 0 : Math.abs(pcm[2 * i]!);
    const right = i === frames ? 0 : Math.abs(pcm[2 * i + 1]!);
    if (!Number.isFinite(left + right))
      throw new Error('Non-finite analysis PCM.');
    if (Math.max(left, right) >= 32767 / 32768) {
      if (first < 0) first = i;
      peak = Math.max(peak, left, right);
      channelMask |=
        (left >= 32767 / 32768 ? 1 : 0) | (right >= 32767 / 32768 ? 2 : 0);
      count++;
    } else if (first >= 0) {
      const duration = i - first;
      evidence.measure(
        'clipping',
        {
          startSample: scope.startSample + first,
          endSample: scope.startSample + i,
        },
        [
          metric(method, 'fullScaleFrames', 'samples', duration),
          metric(method, 'samplePeakDbfs', 'dBFS', 20 * Math.log10(peak)),
          metric(
            method,
            'affectedChannels',
            'count',
            channelMask === 3 ? 2 : 1,
          ),
        ],
        [
          'Stereo union of contiguous near-full-scale samples. Attenuated clipping may be missed.',
        ],
        'Inspect the waveform and upstream gain.',
        duration >= 3 || peak > 1
          ? {
              confidence: peak > 1 ? 0.95 : 0.65,
              limitations: [
                'Floating-point overs can remain recoverable. Peaks alone do not prove damage.',
              ],
              suggestion:
                'Check for overload at fixed-point conversion and inspect sustained peaks before repair.',
            }
          : undefined,
      );
      first = -1;
      peak = 0;
      channelMask = 0;
    }
  }
  if (!count)
    evidence.measure(
      'clipping',
      scope,
      [metric(method, 'fullScaleFrames', 'samples', 0)],
      ['This count excludes attenuated plateaus and intersample peaks.'],
      'Check the source before gain changes if distortion is audible.',
    );
  measureAttenuatedPlateaus(pcm, scope, evidence, signal);
  signal.throwIfAborted();
  evidence.cover('clipping', 'measured');
}

export function measureEngineeringDynamics(
  pcm: Float32Array,
  scope: EngineeringInterval,
  evidence: ReturnType<typeof engineeringEvidence>,
  signal: AbortSignal,
) {
  if (pcm.length !== 2 * (scope.endSample - scope.startSample) || !pcm.length)
    throw new Error('INVALID_RANGE: Expected exact stereo analysis PCM.');
  const window = 24000;
  const method = {
    method: 'stereo-peak-rms',
    methodVersion: '1',
    uncertainty:
      'Linear sample peak and unweighted RMS over up to 500 ms. No intersample estimate.',
  };
  for (let offset = 0; offset < pcm.length / 2; offset += window) {
    signal.throwIfAborted();
    const end = Math.min(offset + window, pcm.length / 2);
    let peak = 0;
    let energy = 0;
    for (let i = offset * 2; i < end * 2; i++) {
      const value = pcm[i]!;
      if (!Number.isFinite(value)) throw new Error('Non-finite analysis PCM.');
      peak = Math.max(peak, Math.abs(value));
      energy += value * value;
    }
    const rms = Math.sqrt(energy / (2 * (end - offset)));
    const level = (name: string, value: number, unit: 'dBFS' | 'dB') =>
      metric(
        method,
        name,
        unit,
        value > 0 ? 20 * Math.log10(value) : null,
        'Digital silence has no finite logarithmic level.',
      );
    const metrics = [
      level('samplePeakDbfs', peak, 'dBFS'),
      level('rmsDbfs', rms, 'dBFS'),
      level('crestFactorDb', rms ? peak / rms : 0, 'dB'),
    ];
    const dense = end - offset >= 12000 && rms > 0.25 && peak / rms < 1.35;
    evidence.measure(
      'dynamics',
      {
        startSample: scope.startSample + offset,
        endSample: scope.startSample + end,
      },
      metrics,
      ['Window boundaries can split transients.'],
      'Compare peak and average levels across adjacent windows.',
      dense
        ? {
            confidence: 0.55,
            limitations: [
              'Sustained waveforms can have naturally low crest factor.',
            ],
            suggestion:
              'Inspect unusually dense high-level audio for excessive limiting.',
          }
        : undefined,
    );
  }
  evidence.cover('dynamics', 'measured');
}
