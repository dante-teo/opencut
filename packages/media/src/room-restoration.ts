import { runMediaTool, MediaError } from './process.js';
import type { AudioEffect } from './audio-effects.js';

export type RoomEffect = Extract<
  AudioEffect,
  { type: 'echo-reduction' | 'dereverb' }
>;
export interface RoomReport {
  stageId?: string;
  kind: 'echo' | 'diffuse';
  startSample: number;
  endSample: number;
  estimatedDelaysMs: number[];
  delayedCorrelationBefore: number | null;
  delayedCorrelationAfter: number | null;
  lateToEarlyBeforeDb: number | null;
  lateToEarlyAfterDb: number | null;
  confidence: number;
  applied: boolean;
  reason: string;
  limitations: string[];
}
export interface RoomControl {
  engineeringRoles?:
    ((voice: Float32Array, bed: Float32Array) => void) | undefined;
  vocalMixReports?: Record<string, unknown>[] | undefined;
  pitchReports?: import('./vocal-pitch.js').PitchReport[] | undefined;
  declipReports?: import('./declip.js').DeclipReport[] | undefined;
  declipBudget?:
    { remainingBytes: number; remainingRegions: number } | undefined;
  scratch?: (() => Promise<string>) | undefined;
  denoiseReports?: import('./denoise.js').DenoiseReport[] | undefined;
  signal?: AbortSignal | undefined;
  reports?: RoomReport[] | undefined;
  maxMemoryBytes?: number | undefined;
}
export const roomVersion = 'room-48k-v1';
const rate = 48000;
const hop = 480;
const clamp = (value: number) => Math.min(1, Math.max(0, value));
export function isRoomEffect(effect: AudioEffect): effect is RoomEffect {
  return effect.type === 'echo-reduction' || effect.type === 'dereverb';
}

// Local FFT for zero-padded linear autocorrelation. The existing filter graph
// has no primitive for estimating a range of sample-accurate echo lags.
function transform(real: Float64Array, imag: Float64Array, inverse: boolean) {
  const size = real.length;
  for (let i = 1, j = 0; i < size; i++) {
    let bit = size >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const a = real[i]!,
        b = imag[i]!;
      real[i] = real[j]!;
      imag[i] = imag[j]!;
      real[j] = a;
      imag[j] = b;
    }
  }
  for (let width = 2; width <= size; width *= 2) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / width;
    const wr = Math.cos(angle),
      wi = Math.sin(angle);
    for (let base = 0; base < size; base += width) {
      let r = 1,
        q = 0;
      for (let j = 0; j < width / 2; j++) {
        const a = base + j,
          b = a + width / 2;
        const x = real[b]! * r - imag[b]! * q;
        const y = real[b]! * q + imag[b]! * r;
        real[b] = real[a]! - x;
        imag[b] = imag[a]! - y;
        real[a] = real[a]! + x;
        imag[a] = imag[a]! + y;
        const next = r * wr - q * wi;
        q = r * wi + q * wr;
        r = next;
      }
    }
  }
}

function correlation(samples: Float32Array, lag: number) {
  let xx = 0,
    yy = 0,
    xy = 0;
  for (let i = lag * 2; i < samples.length; i++) {
    const a = samples[i - lag * 2]!,
      b = samples[i]!;
    xx += a * a;
    yy += b * b;
    xy += a * b;
  }
  return {
    value: xx > 1e-12 && yy > 1e-12 ? xy / Math.sqrt(xx * yy) : null,
    slope: xy / (xx + 1e-10),
  };
}

function estimateEcho(
  samples: Float32Array,
  minMs: number,
  maxMs: number,
  signal?: AbortSignal,
) {
  const count = samples.length / 2;
  const lower = Math.ceil(minMs * 48),
    upper = Math.min(Math.floor(maxMs * 48), count - 480);
  const empty = {
    lag: 0,
    confidence: 0,
    gain: 0,
    reason: 'INSUFFICIENT_CONTEXT',
  };
  if (upper < lower) return empty;
  const size = 262144,
    span = Math.min(count, size / 2);
  const blocks = Math.min(6, Math.ceil(count / span));
  const sums = new Float64Array(upper + 1);
  const real = new Float64Array(size),
    imag = new Float64Array(size);
  let energy = 0;
  for (let block = 0; block < blocks; block++) {
    const start = Math.round(
      ((count - span) * block) / Math.max(1, blocks - 1),
    );
    for (let ch = 0; ch < 2; ch++) {
      signal?.throwIfAborted();
      real.fill(0);
      imag.fill(0);
      for (let i = 1; i < span; i++) {
        const p = 2 * (start + i) + ch;
        real[i] = samples[p]! - 0.94 * samples[p - 2]!;
      }
      transform(real, imag, false);
      for (let i = 0; i < size; i++) {
        real[i] = real[i]! ** 2 + imag[i]! ** 2;
        imag[i] = 0;
      }
      transform(real, imag, true);
      energy += real[0]! / size;
      for (let i = lower; i <= upper; i++) sums[i] = sums[i]! + real[i]! / size;
    }
  }
  if (energy < 1e-9) return { ...empty, reason: 'SILENCE' };
  let lag = lower;
  for (let i = lower + 1; i <= upper; i++)
    if (Math.abs(sums[i]!) > Math.abs(sums[lag]!)) lag = i;
  const peak = Math.abs(sums[lag]!) / energy;
  let competitor = 0;
  for (let i = lower; i <= upper; i++)
    if (Math.abs(i - lag) > 36)
      competitor = Math.max(competitor, Math.abs(sums[i]!) / energy);
  const { value, slope } = correlation(samples, lag);
  const ambiguous =
    competitor > peak * 0.76 || peak > 0.51 || Math.abs(slope) > 0.85;
  const confidence =
    ambiguous || value === null || Math.sign(slope) !== Math.sign(sums[lag]!)
      ? 0
      : clamp((peak - 0.055) / 0.19) * clamp((peak - competitor) / 0.09);
  // Invert r = a/(1+a²) for a single delayed copy. Regularization and a
  // bounded finite inverse prevent unstable feedback on uncertain material.
  const r = Math.min(0.47, peak);
  const gain =
    Math.sign(slope) *
    Math.min(
      0.72,
      Math.abs(slope) * 1.25,
      (2 * r) / (1 + Math.sqrt(1 - 4 * r * r)),
    ) *
    0.98;
  return {
    lag,
    gain,
    confidence,
    reason: ambiguous
      ? 'AMBIGUOUS_REPEAT'
      : confidence < 0.45
        ? 'LOW_CONFIDENCE'
        : 'ISOLATED_DELAY',
  };
}

interface Tail {
  start: number;
  end: number;
  low: number;
  high: number;
}
function findTails(samples: Float32Array) {
  const frames = Math.floor(samples.length / (hop * 2));
  const power = new Float64Array(frames),
    high = new Float64Array(frames);
  let maximum = 0;
  for (let i = 0; i < frames; i++) {
    let total = 0,
      detail = 0;
    for (let j = i * hop * 2; j < (i + 1) * hop * 2; j++) {
      const x = samples[j]!;
      total += x * x;
      detail += (x - (samples[j - 2] ?? x)) ** 2 / 4;
    }
    power[i] = total;
    high[i] = detail;
    maximum = Math.max(maximum, total);
  }
  const tails: Tail[] = [];
  if (maximum < 1e-9) return tails;
  for (let i = 0; i + 15 < frames && tails.length < 128; i++) {
    const attack = power[i]!;
    if (
      attack < maximum * 0.003 ||
      attack < (power[i - 1] ?? 0) * 2.5 ||
      attack < (power[i - 2] ?? 0) * 3
    )
      continue;
    let peak = i;
    for (let j = i + 1; j <= i + 4; j++) if (power[j]! > power[peak]!) peak = j;
    let end = peak + 5,
      falling = 0,
      present = 0,
      band = 0,
      energy = 0;
    for (; end < Math.min(frames, peak + 60); end++) {
      const p = power[end]!;
      if (
        p < power[peak]! * 1e-6 ||
        p > power[end - 1]! * 2.1 ||
        p > power[peak]! * 0.78
      )
        break;
      if (p < power[end - 1]!) falling++;
      present++;
      band += high[end]!;
      energy += p;
    }
    if (
      present < 10 ||
      falling / present < 0.55 ||
      power[end - 1]! > power[peak + 5]! * 0.48 ||
      energy < power[peak]! * 0.001
    )
      continue;
    const fraction = clamp(band / Math.max(energy, 1e-12));
    tails.push({
      start: (peak + 5) * hop,
      end: end * hop,
      low: 0.48 + 0.22 * (1 - fraction),
      high: 0.48 + 0.22 * fraction,
    });
    i = end - 1;
  }
  return tails;
}
function lateRatio(samples: Float32Array, tails: Tail[]) {
  let early = 0,
    late = 0;
  for (const tail of tails) {
    for (let i = Math.max(0, tail.start - 5 * hop) * 2; i < tail.start * 2; i++)
      early += samples[i]! ** 2;
    for (let i = tail.start * 2; i < tail.end * 2; i++)
      late += samples[i]! ** 2;
  }
  return early > 1e-12 ? 10 * Math.log10(Math.max(1e-15, late / early)) : null;
}

function echoFilter(
  label: string,
  lag: number,
  gain: number,
  strength: number,
) {
  const labels = Array.from({ length: 5 }, (_, i) => `[${label}e${i}]`);
  const parts = [`asplit=5${labels.join('')}`];
  for (let i = 1; i <= 4; i++)
    parts.push(
      `${labels[i]}adelay=${lag * i}S:all=1,volume=${strength * (-gain) ** i}[${label}d${i}]`,
    );
  parts.push(
    `${labels[0]}${labels
      .slice(1)
      .map((_, i) => `[${label}d${i + 1}]`)
      .join('')}amix=inputs=5:duration=first:normalize=0`,
  );
  return parts.join(';');
}
function diffuseFilter(
  label: string,
  tails: Tail[],
  strength: number,
  count: number,
) {
  // Symmetric three-tap low band and complementary high band. The same gain
  // envelopes control both channels. Compensate the one-sample FIR delay.
  const mask = (band: 'low' | 'high') =>
    tails
      .map(({ start, end, ...weights }) => {
        const ramp = Math.min(960, Math.floor((end - start) / 3));
        return `${strength * weights[band]}*clip(min((n-${start})/${ramp},(${end}-n)/${ramp}),0,1)`;
      })
      .join('+');
  const low = mask('low'),
    high = mask('high');
  const apply = (expr: string) =>
    `aeval='val(0)*(${expr})|val(1)*(${expr})':c=stereo`;
  return [
    `apad=pad_len=2,asplit=3[${label}a][${label}b][${label}c]`,
    `[${label}a]adelay=1S:all=1,atrim=start_sample=1:end_sample=${count + 1},asetpts=N/SR/TB,${apply(`1-0.5*(${low})-0.5*(${high})`)}[${label}mid]`,
    `[${label}b]atrim=start_sample=1:end_sample=${count + 1},asetpts=N/SR/TB[${label}next]`,
    `[${label}c]adelay=2S:all=1,atrim=start_sample=1:end_sample=${count + 1},asetpts=N/SR/TB[${label}prev]`,
    `[${label}next][${label}prev]amix=inputs=2:duration=first:normalize=0,${apply(`0.25*((${high})-(${low}))`)}[${label}side]`,
    `[${label}mid][${label}side]amix=inputs=2:duration=first:normalize=0`,
  ].join(';');
}

export function inspectRoom(
  samples: Float32Array,
  effect: RoomEffect,
  startSample: number,
  label: string,
  analysisOnly: boolean,
  signal?: AbortSignal,
) {
  const count = samples.length / 2;
  const echo = effect.type === 'echo-reduction';
  const strength = effect.strength ?? (echo ? 0.4 : 0.3);
  const estimate = echo
    ? estimateEcho(
        samples,
        effect.minDelayMs ?? 30,
        effect.maxDelayMs ?? 500,
        signal,
      )
    : undefined;
  const tails = echo ? [] : findTails(samples);
  const confidence =
    estimate?.confidence ??
    (tails.length ? Math.min(0.9, 0.55 + tails.length * 0.08) : 0);
  const applied =
    !analysisOnly &&
    effect.enabled !== false &&
    strength > 0 &&
    confidence >= 0.45;
  const report: RoomReport = {
    ...(effect.id ? { stageId: effect.id } : {}),
    kind: echo ? 'echo' : 'diffuse',
    startSample,
    endSample: startSample + count,
    estimatedDelaysMs:
      estimate && confidence >= 0.45 ? [estimate.lag / 48] : [],
    delayedCorrelationBefore: estimate?.lag
      ? correlation(samples, estimate.lag).value
      : null,
    delayedCorrelationAfter: null,
    lateToEarlyBeforeDb: lateRatio(samples, tails),
    lateToEarlyAfterDb: null,
    confidence,
    applied,
    reason:
      effect.enabled === false || strength === 0
        ? 'BYPASSED'
        : confidence < 0.45
          ? (estimate?.reason ?? 'LOW_CONFIDENCE')
          : analysisOnly
            ? 'ANALYSIS_ONLY'
            : (estimate?.reason ?? 'DECAYING_TAIL'),
    limitations: echo
      ? [
          'Estimates one dominant stationary delay. Periodic material and repeated performances can be ambiguous.',
        ]
      : [
          'Uses isolated decaying tails after attacks. Sustained sources and overlapping attacks can hide room decay.',
        ],
  };
  const filter = !applied
    ? ''
    : estimate
      ? echoFilter(label, estimate.lag, estimate.gain, strength)
      : diffuseFilter(label, tails, strength, count);
  return {
    report,
    filter,
    measure(output: Float32Array) {
      if (estimate?.lag)
        report.delayedCorrelationAfter = correlation(
          output,
          estimate.lag,
        ).value;
      if (!echo) report.lateToEarlyAfterDb = lateRatio(output, tails);
    },
  };
}

export async function readRoomPcm(
  args: string[],
  graph: string,
  count: number,
  control: RoomControl,
) {
  const bytes = count * 8;
  if (
    !Number.isSafeInteger(bytes) ||
    count <= 0 ||
    count > rate * 600 ||
    bytes * 4 + 8 * 1024 * 1024 > (control.maxMemoryBytes ?? 1073741824)
  )
    throw new MediaError(
      'Room processing exceeds memory budget or 600-second limit.',
    );
  if (Buffer.byteLength(graph) > 120000)
    throw new MediaError('Room filter graph exceeds the bounded command size.');
  const data = await runMediaTool(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-xerror',
      ...args,
      '-filter_complex_threads',
      '1',
      '-filter_complex',
      graph,
      '-map',
      '[audio]',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-c:a',
      'pcm_f32le',
      '-f',
      'f32le',
      '-',
    ],
    bytes + 4096,
    600000,
    { signal: control.signal },
  );
  if (data.length !== bytes)
    throw new MediaError(
      `Incomplete room PCM. Expected ${bytes} bytes, received ${data.length}.`,
    );
  const pcm = new Float32Array(count * 2);
  for (let i = 0; i < pcm.length; i++) {
    const value = data.readFloatLE(i * 4);
    if (!Number.isFinite(value)) throw new MediaError('Non-finite room PCM.');
    pcm[i] = value;
  }
  return pcm;
}
