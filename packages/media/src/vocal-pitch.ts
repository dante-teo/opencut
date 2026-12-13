import {
  pitchCurveValue,
  pitchOverlap,
  resolvePitchCurves,
  type ResolvedPitchCurve,
} from '@opencut/shared';

// Interleaved stereo, 48 kHz. All positions outside the DSP loop are timeline samples.
export const pitchVersion = 'period-ola-1';
export type PitchTarget =
  | { mode: 'curves' }
  | { mode: 'notes'; notes: number[] }
  | { mode: 'scale'; root: number; scale: 'major' | 'minor' | 'chromatic' };
export interface PitchSettings {
  target: PitchTarget;
  curves?: import('@opencut/shared').PitchCurve[] | undefined;
  tuningHz?: number | undefined;
  strength?: number | undefined;
  transitionMs?: number | undefined;
  preserveFormants?: boolean | undefined;
  maxShiftCents?: number | undefined;
}
export function resolvePitch(settings: PitchSettings) {
  return {
    target: settings.target,
    ...(settings.curves !== undefined && { curves: settings.curves }),
    tuningHz: settings.tuningHz ?? 440,
    strength: settings.strength ?? 0.6,
    transitionMs: settings.transitionMs ?? 80,
    preserveFormants: settings.preserveFormants ?? true,
    maxShiftCents: settings.maxShiftCents ?? 200,
  };
}
export function pitchNotes(target: PitchTarget) {
  if (target.mode === 'curves') return [];
  if (target.mode === 'notes') return [...target.notes].sort((a, b) => a - b);
  const degrees =
    target.scale === 'major' ? [0, 2, 4, 5, 7, 9, 11] : [0, 2, 3, 5, 7, 8, 10];
  return Array.from({ length: 128 }, (_, i) => i).filter(
    (n) =>
      target.scale === 'chromatic' ||
      degrees.includes((n + 12 - target.root) % 12),
  );
}
export function nearestPitch(midi: number, notes: number[]) {
  return notes.reduce((best, n) =>
    Math.abs(n - midi) < Math.abs(best - midi) - 1e-9 ? n : best,
  );
}
const limitations = [
  'Isolated monophonic voice, 65–1000 Hz. Periodicity is a confidence estimate. Octaves, close harmonies and missing fundamentals can be ambiguous.',
];
const clamp = (v: number, limit: number) =>
  Math.min(limit, Math.max(-limit, v));

// Normalized autocorrelation on a box-filtered 12 kHz analysis signal.
// Compare equal spans at every lag and refine the peak between samples.
function estimate(
  pcm: Float32Array,
  center: number,
  x: Float64Array,
  corr: Float64Array,
) {
  const count = pcm.length / 2;
  const from = Math.max(
    0,
    Math.min(count - 4 * x.length, center - 2 * x.length),
  );
  const size = Math.min(x.length, Math.floor(count / 4));
  let left = 0,
    right = 0;
  for (let i = from; i < from + size * 4; i++) {
    left += pcm[i * 2]! ** 2;
    right += pcm[i * 2 + 1]! ** 2;
  }
  if (!Number.isFinite(left + right)) throw new Error('Invalid pitch PCM.');
  if (size < 384 || Math.max(left, right) < size * 4e-8)
    return { hz: null, confidence: 0, issue: null };
  let mean = 0;
  for (let i = 0; i < size; i++) {
    const k = (from + 4 * i) * 2 + Number(right > left);
    x[i] = (pcm[k]! + pcm[k + 2]! + pcm[k + 4]! + pcm[k + 6]!) / 4;
    mean += x[i]! / size;
  }
  for (let i = 0; i < size; i++) x[i] = x[i]! - mean;
  const span = size - 186;
  for (let lag = 1; lag <= 186; lag++) {
    let dot = 0,
      energy = 0;
    const offset = Math.floor((186 - lag) / 2);
    for (let j = offset; j < span + offset; j++) {
      const a = x[j]!,
        b = x[j + lag]!;
      dot += a * b;
      energy += a * a + b * b;
    }
    corr[lag] = (2 * dot) / Math.max(1e-12, energy);
  }
  let peak = 0,
    lag = 0;
  const maxima: number[] = [];
  for (let i = 12; i <= 185; i++) {
    if (corr[i]! >= corr[i - 1]! && corr[i]! > corr[i + 1]!) {
      maxima.push(i);
      peak = Math.max(peak, corr[i]!);
    }
  }
  for (const i of maxima)
    if (corr[i]! >= peak - 0.055) {
      lag = i;
      break;
    }
  const uncertain = {
    hz: null,
    confidence: Math.min(1, peak),
    issue: 'LOW_CONFIDENCE',
  };
  if (!lag || peak < 0.72) return uncertain;
  const a = corr[lag - 1]!,
    b = corr[lag]!,
    c = corr[lag + 1]!;
  const period = lag + clamp((a - c) / (2 * (a - 2 * b + c)), 0.5);
  const hz = 12000 / period;
  if (hz < 64.9 || hz > 1001) return uncertain;
  // A common repeat of two strong tones may be a spurious low F0.
  // Measure fundamental support over complete cycles before accepting it.
  const length = Math.floor(Math.floor(size / period) * period);
  let re = 0,
    im = 0,
    power = 0;
  for (let i = 0; i < length; i++) {
    const phase = (2 * Math.PI * i) / period;
    re += x[i]! * Math.cos(phase);
    im += x[i]! * Math.sin(phase);
    power += x[i]! ** 2;
  }
  const support = (2 * (re * re + im * im)) / Math.max(1e-12, length * power);
  const rival = maxima.some((i) => i < lag * 0.88 && corr[i]! > 0.38);
  if ((support < 0.002 && (rival || peak > 0.9)) || (rival && peak < 0.86))
    return { ...uncertain, issue: 'POLYPHONIC_INPUT' };
  if (b < 0.78) return uncertain;
  return { hz, confidence: Math.min(1, b), issue: null };
}

export function analyzePitch(
  pcm: Float32Array,
  startSample: number,
  tuningHz = 440,
  hopMs = 10,
  signal?: AbortSignal,
) {
  const hopSamples = hopMs * 48;
  if (
    pcm.length % 2 ||
    pcm.length > 2 * 48000 * 600 ||
    !Number.isSafeInteger(startSample) ||
    startSample < 0 ||
    !Number.isSafeInteger(startSample + pcm.length / 2) ||
    !Number.isInteger(hopMs) ||
    hopMs < 5 ||
    hopMs > 50 ||
    !Number.isFinite(tuningHz) ||
    tuningHz < 400 ||
    tuningHz > 480
  )
    throw new Error('Invalid pitch analysis bounds.');
  const frames = [];
  const issues = new Set<string>();
  const x = new Float64Array(576),
    corr = new Float64Array(187);
  for (let i = 0; i < pcm.length / 2; i += hopSamples) {
    signal?.throwIfAborted();
    const end = Math.min(pcm.length / 2, i + hopSamples);
    // The longer tracking window can straddle a silence or a consonant.
    // Gate each output interval independently before admitting it to synthesis.
    let energy = 0,
      peak = 0;
    for (let j = 2 * i; j < 2 * end; j++) {
      const value = pcm[j]!;
      if (!Number.isFinite(value)) throw new Error('Invalid pitch PCM.');
      energy += value * value;
      peak = Math.max(peak, Math.abs(value));
    }
    const meanSquare = energy / (2 * (end - i));
    const { hz, confidence, issue } =
      meanSquare < 5e-9
        ? { hz: null, confidence: 0, issue: null }
        : peak * peak > 64 * meanSquare
          ? { hz: null, confidence: 0, issue: 'LOW_CONFIDENCE' }
          : estimate(pcm, Math.floor((i + end) / 2), x, corr);
    if (issue) issues.add(issue);
    const midi = hz === null ? null : 69 + 12 * Math.log2(hz / tuningHz);
    frames.push({
      startSample: startSample + i,
      endSample: startSample + end,
      voiced: hz !== null,
      f0Hz: hz,
      midi,
      deviationCents:
        midi === null ? null : 100 * (midi - Math.ceil(midi - 0.5 - 1e-9)),
      confidence,
      issue,
    });
  }
  return {
    version: pitchVersion,
    tuningHz,
    hopSamples,
    frames,
    limitations: [...limitations],
    warnings: [...issues],
  };
}

export function correctPitch(
  pcm: Float32Array,
  startSample: number,
  settings: PitchSettings,
  signal?: AbortSignal,
  resolved?: readonly ResolvedPitchCurve[],
) {
  const options = resolvePitch(settings);
  if (options.target.mode === 'curves' && resolved === undefined) {
    const index =
      settings.curves?.findIndex((curve) => curve.anchor === 'source') ?? -1;
    if (index >= 0) {
      const path = `settings.curves.${index}.anchor`;
      throw Object.assign(
        new Error(
          `INVALID_ANCHOR at ${path}: source-anchored pitch requires a resolved source sample mapping.`,
        ),
        { code: 'INVALID_ANCHOR', path },
      );
    }
  }
  const mapped =
    options.target.mode === 'curves'
      ? (resolved ??
        resolvePitchCurves(
          settings.curves ?? [],
          startSample,
          0,
          pcm.length / 2,
        ))
      : undefined;
  const analysis = analyzePitch(pcm, startSample, options.tuningHz, 10, signal);
  if (mapped) {
    const conflict = pitchOverlap(mapped);
    if (conflict) {
      const path = `settings.curves.${mapped.indexOf(conflict)}.start`;
      throw Object.assign(
        new Error(
          `OVERLAP at ${path}: active pitch intervals must be disjoint.`,
        ),
        { code: 'OVERLAP', path },
      );
    }
  }
  const curves = mapped
    ?.filter((c) => c.active)
    .sort((a, b) => a.active!.startSample - b.active!.startSample);
  const notes =
    options.target.mode === 'curves' ? [] : pitchNotes(options.target);
  const controlAt = (sample: number) => {
    if (!curves) return null;
    let lo = 0,
      hi = curves.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (curves[mid]!.active!.startSample <= sample) lo = mid + 1;
      else hi = mid;
    }
    return lo ? pitchCurveValue(curves[lo - 1]!, sample) : null;
  };
  const localTarget = (sample: number, midi: number) => {
    const control = controlAt(sample);
    if (!control) return null;
    return control.unit === 'midi' ? control.value : midi + control.value / 100;
  };
  const warnings = new Set(analysis.warnings);
  const output = pcm.slice();
  const frames = analysis.frames.map((frame) => {
    const targetMidi =
      frame.midi === null
        ? null
        : curves
          ? localTarget(
              Math.floor((frame.startSample + frame.endSample) / 2),
              frame.midi,
            )
          : nearestPitch(frame.midi, notes);
    const requestedShiftCents =
      targetMidi === null
        ? 0
        : (targetMidi - frame.midi!) * 100 * options.strength;
    return {
      ...frame,
      targetMidi,
      requestedShiftCents,
      appliedShiftCents: 0,
      formantsPreserved: false,
    };
  });
  const hop = analysis.hopSamples;
  const alpha = options.transitionMs
    ? -Math.expm1(-10 / options.transitionMs)
    : 1;
  for (let begin = 0; options.strength && begin < frames.length;) {
    if (!frames[begin]!.voiced) {
      begin++;
      continue;
    }
    let end = begin + 1;
    while (
      end < frames.length &&
      frames[end]!.voiced &&
      Math.abs(frames[end]!.midi! - frames[end - 1]!.midi!) < 4
    )
      end++;
    const lo = begin * hop,
      hi = Math.min(end * hop, pcm.length / 2);
    if (hi - lo < 1920) {
      warnings.add('LOW_CONFIDENCE');
      begin = end;
      continue;
    }
    let shift = 0,
      active = false;
    for (let i = begin; i < end; i++) {
      const f = frames[i]!;
      const wanted = clamp(f.requestedShiftCents, options.maxShiftCents);
      if (wanted !== f.requestedShiftCents) warnings.add('SHIFT_LIMIT');
      shift = curves
        ? wanted *
          (controlAt(Math.floor((f.startSample + f.endSample) / 2))?.gain ?? 0)
        : shift + alpha * (wanted - shift);
      f.appliedShiftCents = shift;
      f.formantsPreserved = options.preserveFormants;
      if (Math.abs(shift) > 0.1) active = true;
      if (
        Math.abs(shift) > 300 ||
        (!options.preserveFormants && Math.abs(shift) > 1)
      )
        warnings.add('FORMANT_LIMIT');
    }
    if (curves && !active)
      active = curves.some(
        (c) =>
          c.active!.startSample < startSample + hi &&
          c.active!.endSample > startSample + lo &&
          (c.unit === 'midi' || c.points.some((p) => p.value !== 0)),
      );
    if (!active) {
      for (let i = begin; i < end; i++) {
        frames[i]!.appliedShiftCents = 0;
        frames[i]!.formantsPreserved = false;
      }
      begin = end;
      continue;
    }
    // Integrate source and output epochs independently. Repeating or skipping
    // whole periods changes F0 without stretching the source time axis. Fixed
    // grain bandwidth retains the vocal-tract impulse response. Both channels
    // share epochs, weights and fractional interpolation positions.
    const sampleControl = (t: number, key: 'f0Hz' | 'appliedShiftCents') => {
      const pos = Math.max(begin, Math.min(end - 1, t / hop - 0.5));
      const i = Math.floor(pos),
        u = pos - i;
      return (
        frames[i]![key]! * (1 - u) + frames[Math.min(end - 1, i + 1)]![key]! * u
      );
    };
    const period = (t: number) => 48000 / sampleControl(t, 'f0Hz');
    const weights = new Float32Array(hi - lo);
    output.fill(0, lo * 2, hi * 2);
    let source = lo,
      next = source + period(source);
    for (let dst = lo; dst < hi + 1100;) {
      signal?.throwIfAborted();
      while ((source + next) / 2 < dst && next < hi) {
        source = next;
        next += period(source);
      }
      let cents = sampleControl(dst, 'appliedShiftCents');
      if (curves) {
        const control = controlAt(startSample + Math.floor(dst));
        const midi =
          69 + 12 * Math.log2(sampleControl(dst, 'f0Hz') / options.tuningHz);
        const requested = control
          ? (control.unit === 'midi'
              ? (control.value - midi) * 100
              : control.value) * options.strength
          : 0;
        cents = clamp(requested, options.maxShiftCents) * (control?.gain ?? 0);
        if (Math.abs(requested) > options.maxShiftCents)
          warnings.add('SHIFT_LIMIT');
        if (
          Math.abs(cents) > 300 ||
          (!options.preserveFormants && Math.abs(cents) > 1)
        )
          warnings.add('FORMANT_LIMIT');
      }
      const ratio = 2 ** (cents / 1200);
      const rate = options.preserveFormants ? 1 : ratio;
      const radius = period(source) / rate;
      for (
        let j = Math.max(lo, Math.ceil(dst - radius));
        j < Math.min(hi, dst + radius);
        j++
      ) {
        const x = source + (j - dst) * rate;
        if (x < lo || x >= hi - 1) continue;
        const k = Math.floor(x),
          frac = x - k;
        const w = 0.5 + 0.5 * Math.cos((Math.PI * (j - dst)) / radius);
        weights[j - lo] = weights[j - lo]! + w;
        for (let c = 0; c < 2; c++) {
          const a = 2 * k + c,
            b = 2 * j + c;
          output[b] =
            output[b]! + w * (pcm[a]! + frac * (pcm[a + 2]! - pcm[a]!));
        }
      }
      dst += period(dst) / ratio;
    }
    for (let j = lo; j < hi; j++) {
      const weight = weights[j - lo]!;
      const envelope = curves ? (controlAt(startSample + j)?.gain ?? 0) : 1;
      const mix =
        weight < 0.05
          ? 0
          : Math.min(envelope, (j - lo) / 480, (hi - 1 - j) / 480);
      for (let c = 0; c < 2; c++) {
        const k = 2 * j + c;
        output[k] = mix
          ? pcm[k]! * (1 - mix) + (mix * output[k]!) / weight
          : pcm[k]!;
      }
    }
    begin = end;
  }
  return {
    output,
    report: {
      ...analysis,
      settings: options,
      ...(mapped && { resolvedCurves: mapped }),
      frames,
      warnings: [...warnings],
      limitations: [
        ...limitations,
        'Envelope protection uses unscaled pitch-synchronous grains. Sparse harmonics, fast changes and large shifts can color vowels. Applied shifts describe synthesis before 10 ms boundary fades.',
      ],
    },
  };
}
export type PitchReport = ReturnType<typeof correctPitch>['report'] & {
  stageId?: string | undefined;
  clipId?: string | undefined;
  stemId?: string | undefined;
};
