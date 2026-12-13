import { setImmediate as yieldTurn } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { accountRenderBytes } from './render-budget.js';
import type { RoomControl } from './room-restoration.js';

export const declipVersion = 'declip-48k-v1';
export interface DeclipSettings {
  sensitivity?: number | undefined;
  maxRepairMs?: number | undefined;
  thresholdDbfs?: number | undefined;
}
export function resolveDeclip(settings: DeclipSettings) {
  const { sensitivity = 0.5, maxRepairMs = 2, thresholdDbfs } = settings;
  if (
    !(
      Number.isFinite(sensitivity) &&
      sensitivity >= 0 &&
      sensitivity <= 1 &&
      Number.isFinite(maxRepairMs) &&
      maxRepairMs >= 0.1 &&
      maxRepairMs <= 10
    ) ||
    (thresholdDbfs !== undefined &&
      !(
        Number.isFinite(thresholdDbfs) &&
        thresholdDbfs >= -24 &&
        thresholdDbfs <= 0
      ))
  )
    throw new Error('INVALID_REQUEST: Invalid declip settings.');
  return {
    sensitivity,
    maxRepairMs,
    ...(thresholdDbfs !== undefined && { thresholdDbfs }),
  };
}
export interface DamageRegion {
  channel: number;
  startSample: number;
  endSample: number;
  sourceStartSample: number;
  sourceEndSample: number;
  thresholdDbfs: number;
  confidence: number;
  state: 'detected' | 'repaired' | 'unresolved' | 'bypassed';
  repairedSamples: number;
  reason?: 'LONG_DAMAGE' | 'INSUFFICIENT_CONTEXT' | 'AMBIGUOUS_CLIP';
}
export interface DeclipReport {
  stageId?: string;
  clipId?: string;
  stemId?: string;
  algorithm: string;
  settings: ReturnType<typeof resolveDeclip>;
  thresholdsDbfs: {
    channel: number;
    positive: number | null;
    negative: number | null;
  }[];
  regions: DamageRegion[];
  repairedSamples: number;
  unresolvedSamples: number;
}
export interface DeclipContext {
  startSample: number;
  sourceStartSample: number;
  channels: 1 | 2;
  stride: 1 | 2;
  /** Linear scale introduced by the graph's mono-to-stereo conversion. */
  inputScale?: number | undefined;
  signal?: AbortSignal | undefined;
  maxRegions?: number | undefined;
  stageId?: string | undefined;
  clipId?: string | undefined;
  stemId?: string | undefined;
}

export function cropClipping(
  report: DeclipReport,
  from: number,
  to: number,
): DeclipReport {
  const regions: DamageRegion[] = [];
  let repairedSamples = 0,
    unresolvedSamples = 0;
  for (const region of report.regions) {
    const startSample = Math.max(from, region.startSample);
    const endSample = Math.min(to, region.endSample);
    if (endSample <= startSample) continue;
    const length = endSample - startSample;
    const repaired = region.state === 'repaired' ? length : 0;
    repairedSamples += repaired;
    if (region.state === 'unresolved') unresolvedSamples += length;
    regions.push({
      ...region,
      startSample,
      endSample,
      repairedSamples: repaired,
      sourceStartSample:
        region.sourceStartSample + (startSample - region.startSample),
      sourceEndSample: region.sourceEndSample - (region.endSample - endSample),
    });
  }
  return { ...report, regions, repairedSamples, unresolvedSamples };
}

// The caller owns the private render directory and its cleanup. Charge the
// entire known extent before creating the file, including the WAV header.
export async function writeDeclipPcm(pcm: Float32Array, control: RoomControl) {
  const bytes = 44 + pcm.byteLength;
  if (!control.scratch)
    throw new Error(
      'UNSUPPORTED: Declip requires private render scratch space.',
    );
  control.signal?.throwIfAborted();
  if (control.declipBudget) {
    if (bytes > control.declipBudget.remainingBytes)
      throw new Error(
        'BUDGET: Declip intermediate exceeds temporary storage limit.',
      );
    control.declipBudget.remainingBytes -= bytes;
  }
  accountRenderBytes(bytes);
  const path = join(await control.scratch(), `declip-${randomUUID()}.wav`);
  const data = Buffer.allocUnsafe(bytes);
  data.write('RIFF', 0);
  data.writeUInt32LE(bytes - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(3, 20);
  data.writeUInt16LE(2, 22);
  data.writeUInt32LE(48000, 24);
  data.writeUInt32LE(384000, 28);
  data.writeUInt16LE(8, 32);
  data.writeUInt16LE(32, 34);
  data.write('data', 36);
  data.writeUInt32LE(pcm.byteLength, 40);
  for (let i = 0; i < pcm.length; i++) {
    if (i % 131072 === 0) {
      await yieldTurn();
      control.signal?.throwIfAborted();
    }
    data.writeFloatLE(pcm[i]!, 44 + i * 4);
  }
  await writeFile(path, data, {
    flag: 'wx',
    mode: 0o600,
    signal: control.signal,
  });
  control.signal?.throwIfAborted();
  return path;
}

// Fit x[n+1] - 2x[n] + x[n-1] = -k*x[n] on intact samples.
// For locally sinusoidal material k = 2 - 2*cos(angular frequency).
// Blend predictions from both sides and reject inconsistent extrapolations.
function predict(
  at: (i: number) => number,
  start: number,
  end: number,
  sign: number,
  peak: number,
  sensitivity: number,
  intact: (i: number) => boolean,
) {
  const width = end - start;
  const x = (i: number) => sign * at(i);
  const left = x(start - 1),
    right = x(end);
  const rise = left - x(start - 2),
    fall = right - x(end + 1);
  const slope = Math.max(rise, fall);
  if (
    Math.min(rise, fall) <= peak * 0.00001 ||
    Math.min(rise, fall) < slope * 0.15 ||
    slope > peak * 0.85
  )
    return;
  let xx = 0,
    xy = 0,
    yy = 0,
    points = 0;
  for (const direction of [-1, 1]) {
    const anchor = direction < 0 ? start - 1 : end;
    for (let j = 1; j <= 14; j++) {
      const i = anchor + direction * j;
      if (!intact(i + direction)) break;
      const a = x(i),
        b = 2 * a - x(i - 1) - x(i + 1);
      xx += a * a;
      xy += a * b;
      yy += b * b;
      points++;
    }
  }
  const k = xy / Math.max(xx, 1e-24);
  const residual = Math.sqrt(Math.max(0, yy - k * xy) / Math.max(1, points));
  const stable =
    k > 0 &&
    k < 0.75 &&
    residual < Math.max(0.00008, slope * 0.045) &&
    Math.acos(1 - k / 2) * (width + 1) < 3.05;
  const tolerance = Math.max(
    0.00004,
    peak * (0.0015 - 0.0013 * sensitivity),
    residual * 1.5,
  );
  if (left + rise - peak <= tolerance || right + fall - peak <= tolerance)
    return;
  const values = new Float32Array(width);
  let mismatch = 0;
  if (stable) {
    let a = left - rise,
      b = left;
    for (let i = 0; i < width; i++) {
      const next = (2 - k) * b - a;
      values[i] = next;
      a = b;
      b = next;
    }
    a = right - fall;
    b = right;
    for (let i = width - 1; i >= 0; i--) {
      const next = (2 - k) * b - a;
      const t = (i + 1) / (width + 1);
      mismatch = Math.max(mismatch, Math.abs(next - values[i]!));
      values[i] = (1 - t) * values[i]! + t * next;
      a = b;
      b = next;
    }
    if (mismatch > peak * (0.1 + 0.15 * sensitivity)) return;
  } else {
    // Hermite interpolation is bounded to short, smooth gaps where a single
    // frequency is a poor fit. Reject steps and straight-edged trapezoids.
    if (
      width < 2 ||
      width > 32 ||
      residual > slope * (0.12 + sensitivity * 0.22) ||
      yy < 1e-14 * xx
    )
      return;
    for (let i = 0; i < width; i++) {
      const t = (i + 1) / (width + 1),
        u = 1 - t;
      values[i] =
        u * u * (1 + 2 * t) * left +
        t * t * (1 + 2 * u) * right +
        (width + 1) * t * u * (u * rise + t * fall);
    }
  }
  let high = peak;
  for (let i = 0; i < width; i++) {
    const v = values[i]!;
    if (
      !Number.isFinite(v) ||
      v <= peak ||
      v > Math.min(peak * 2.5, peak + slope * (width + 1) * 0.65)
    )
      return;
    high = Math.max(high, v);
  }
  if (high - peak < tolerance * (width <= 2 ? 2 : 1)) return;
  return {
    values,
    confidence: stable ? Math.max(0.55, 0.94 - mismatch / peak) : 0.58,
  };
}

export async function processClipping(
  input: Float32Array,
  options: DeclipSettings,
  context: DeclipContext,
  mode: 'detect' | 'repair' | 'bypass',
) {
  const settings = resolveDeclip(options);
  const { channels, stride, signal } = context;
  const scale = context.inputScale ?? 1;
  if (!Number.isFinite(scale) || scale <= 0)
    throw new Error('INVALID_REQUEST: Invalid declip input scale.');
  const count = input.length / stride;
  if (!Number.isSafeInteger(count) || count > 48000 * 600 || channels > stride)
    throw new Error('BUDGET: Invalid declip PCM extent.');
  signal?.throwIfAborted();
  const output = mode === 'repair' ? input.slice() : input;
  const report: DeclipReport = {
    algorithm: declipVersion,
    settings,
    thresholdsDbfs: [],
    regions: [],
    repairedSamples: 0,
    unresolvedSamples: 0,
    ...(context.stageId && { stageId: context.stageId }),
    ...(context.clipId && { clipId: context.clipId }),
    ...(context.stemId && { stemId: context.stemId }),
  };
  const explicit =
    settings.thresholdDbfs === undefined
      ? undefined
      : 10 ** (settings.thresholdDbfs / 20);
  const limit = Math.floor(settings.maxRepairMs * 48);
  const db = (v: number) => (v > 0 ? 20 * Math.log10(v) : null);
  const checkpoint = async () => {
    await yieldTurn();
    signal?.throwIfAborted();
  };
  for (let channel = 0; channel < channels; channel++) {
    const at = (i: number) => input[i * stride + channel]! / scale;
    let positive = 0,
      negative = 0;
    for (let i = 0; i < count; i++) {
      if (i % 65536 === 0) await checkpoint();
      const v = at(i);
      if (!Number.isFinite(v)) throw new Error('Non-finite declip input.');
      positive = Math.max(positive, v);
      negative = Math.max(negative, -v);
    }
    report.thresholdsDbfs.push({
      channel,
      positive: settings.thresholdDbfs ?? db(positive),
      negative: settings.thresholdDbfs ?? db(negative),
    });
    const epsilon = 0.000033 + settings.sensitivity * 0.00001;
    const rail = (v: number) => {
      const level = explicit ?? (v > 0 ? positive : negative);
      return level >= 0.01 && Math.abs(Math.abs(v) - level) <= epsilon;
    };
    const intact = (i: number) => i >= 0 && i < count && !rail(at(i));
    let nextCheck = 0;
    for (let i = 0; i < count;) {
      if (i >= nextCheck) {
        await checkpoint();
        nextCheck = i + 32768;
      }
      if (!rail(at(i))) {
        i++;
        continue;
      }
      const start = i,
        sign = Math.sign(at(i));
      let peak = 0;
      while (i < count && sign * at(i) > 0 && rail(at(i))) {
        peak = Math.max(peak, sign * at(i++));
        if (i >= nextCheck) {
          await checkpoint();
          nextCheck = i + 32768;
        }
      }
      const end = i,
        width = end - start;
      const enough = [1, 2, 3, 4].every(
        (j) => intact(start - j) && intact(end + j - 1),
      );
      const estimate =
        enough && width <= limit
          ? predict(at, start, end, sign, peak, settings.sensitivity, intact)
          : undefined;
      if (
        !estimate &&
        width === 1 &&
        explicit === undefined &&
        peak < 0.99995 &&
        enough
      )
        continue;
      if (report.regions.length >= Math.min(65536, context.maxRegions ?? 65536))
        throw new Error('BUDGET: Too many suspected clipping regions.');
      const region: DamageRegion = {
        channel,
        startSample: context.startSample + start,
        endSample: context.startSample + end,
        sourceStartSample: context.sourceStartSample + start,
        sourceEndSample: context.sourceStartSample + end,
        thresholdDbfs: settings.thresholdDbfs ?? db(peak)!,
        confidence: estimate?.confidence ?? 0.2,
        state: mode === 'bypass' ? 'bypassed' : 'detected',
        repairedSamples: 0,
      };
      if (mode !== 'bypass' && !estimate) {
        region.state = 'unresolved';
        region.reason =
          width > limit
            ? 'LONG_DAMAGE'
            : !enough
              ? 'INSUFFICIENT_CONTEXT'
              : 'AMBIGUOUS_CLIP';
        report.unresolvedSamples += width;
      } else if (mode === 'repair' && estimate) {
        for (let j = 0; j < width; j++) {
          const offset = (start + j) * stride + channel;
          output[offset] = sign * estimate.values[j]! * scale;
          if (channels === 1 && stride === 2)
            output[offset + 1] = output[offset]!;
        }
        region.state = 'repaired';
        region.repairedSamples = width;
        report.repairedSamples += width;
      }
      report.regions.push(region);
    }
  }
  signal?.throwIfAborted();
  return { output, report };
}
