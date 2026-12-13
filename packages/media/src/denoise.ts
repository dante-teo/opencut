import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import type { AudioEffect } from './audio-effects.js';
import { discoverAudioBackends } from './audio-discovery.js';
import { MediaError, runMediaTool } from './process.js';
import { accountRenderBytes, checkRenderBudget } from './render-budget.js';
import type { RoomControl } from './room-restoration.js';

type Denoise = Extract<AudioEffect, { type: 'denoise' }>;
export interface DenoiseReport {
  stageId: string | null;
  backend: 'deepfilternet';
  modelId: 'builtin' | 'local';
  modelSha256: string | null;
  executableSha256: string | null;
  version: string | null;
  strength: number;
  inputSamples: number;
  outputSamples: number;
  delaySamples: number;
  compensatedSamples: number;
  channels: number;
  applied: boolean;
  reason?: string;
}

// Keep the tracked child PID across exec, including during cancellation.
const launch = `import os,resource,sys
limit=int(sys.argv[1])
resource.setrlimit(resource.RLIMIT_FSIZE,(limit,limit))
os.environ.update(RAYON_NUM_THREADS='1',OMP_NUM_THREADS='1',OPENBLAS_NUM_THREADS='1')
os.execv(sys.argv[2],sys.argv[2:])`;

function wave(count: number, stereo: boolean) {
  const frame = stereo ? 8 : 2;
  const data = Buffer.alloc(44 + count * frame);
  data.write('RIFF', 0);
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(stereo ? 3 : 1, 20);
  data.writeUInt16LE(stereo ? 2 : 1, 22);
  data.writeUInt32LE(48000, 24);
  data.writeUInt32LE(frame * 48000, 28);
  data.writeUInt16LE(frame, 32);
  data.writeUInt16LE(stereo ? 32 : 16, 34);
  data.write('data', 36);
  data.writeUInt32LE(count * frame, 40);
  return data;
}

function wetSamples(data: Buffer, padded: number) {
  const invalid = () =>
    new MediaError(
      'INFERENCE_FAILED: Incomplete or unexpected DeepFilterNet WAV.',
    );
  if (
    data.length < 44 ||
    data.toString('ascii', 0, 4) !== 'RIFF' ||
    data.readUInt32LE(4) !== data.length - 8 ||
    data.toString('ascii', 8, 12) !== 'WAVE'
  )
    throw invalid();
  let format = false;
  let samples: Buffer | undefined;
  for (let pos = 12; pos < data.length;) {
    if (pos + 8 > data.length) throw invalid();
    const tag = data.toString('ascii', pos, pos + 4);
    const size = data.readUInt32LE(pos + 4);
    pos += 8;
    if (pos + size + (size % 2) > data.length) throw invalid();
    if (tag === 'fmt ') {
      if (
        format ||
        size < 16 ||
        data.readUInt16LE(pos) !== 1 ||
        data.readUInt16LE(pos + 2) !== 1 ||
        data.readUInt32LE(pos + 4) !== 48000 ||
        data.readUInt16LE(pos + 12) !== 2 ||
        data.readUInt16LE(pos + 14) !== 16
      )
        throw invalid();
      format = true;
    } else if (tag === 'data') {
      if (
        samples ||
        size % 2 ||
        size < (padded - 1920) * 2 ||
        size > padded * 2
      )
        throw invalid();
      samples = data.subarray(pos, pos + size);
    }
    pos += size + (size % 2);
  }
  if (!format || !samples) throw invalid();
  return samples;
}

export async function denoisePcm(
  effect: Denoise,
  audio: { channels: number | null },
  count: number,
  measure: () => Promise<Float32Array>,
  control: RoomControl,
): Promise<string> {
  const signal = control.signal ?? new AbortController().signal;
  const strength = effect.strength ?? 0.35;
  const modelId = effect.model ?? 'builtin';
  const local = modelId === 'local';
  try {
    signal.throwIfAborted();
    if (audio.channels !== 1)
      throw new MediaError(
        'UNSUPPORTED_LAYOUT: DeepFilterNet requires a mono source.',
      );
    if (
      effect.backend !== 'deepfilternet' ||
      !['builtin', 'local'].includes(modelId) ||
      !Number.isFinite(strength) ||
      strength <= 0 ||
      strength > 1 ||
      effect.enabled === false
    )
      throw new MediaError(
        'INVALID_REQUEST: Expected an active DeepFilterNet stage.',
      );
    if (!control.scratch)
      throw new MediaError(
        'UNAVAILABLE: Denoise requires private render scratch space.',
      );
    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > 28800000 ||
      count * 32 + 67108864 > (control.maxMemoryBytes ?? 1073741824)
    )
      throw new MediaError(
        'BUDGET: Denoise exceeds memory or duration limits.',
      );
    const binary = process.env.OPENCUT_DEEPFILTER;
    const python = process.env.OPENCUT_AUDIO_PYTHON;
    const model = local ? process.env.OPENCUT_DEEPFILTER_MODEL : undefined;
    const [engine, configured] = await discoverAudioBackends(
      signal,
      true,
      local,
    );
    if (local && (!model || !configured?.modelSha256))
      throw new MediaError(
        'MODEL_MISSING: Configure an absolute readable OPENCUT_DEEPFILTER_MODEL.',
      );
    if (configured?.state === 'incompatible')
      throw new MediaError('MODEL_INCOMPATIBLE: ' + configured.reason);
    if (!binary || !python || engine?.state !== 'available' || !engine.sha256)
      throw new MediaError(
        'UNAVAILABLE: ' + (engine?.reason ?? 'DeepFilterNet unavailable.'),
      );
    const modelSha256 = configured?.modelSha256 ?? engine.sha256;
    const padded = Math.ceil(count / 480) * 480 + 4800;
    const limit = 2 * padded + 4096;
    accountRenderBytes(44 + padded * 2 + limit + 44 + count * 8);
    const dry = await measure();
    if (dry.length !== count * 2)
      throw new MediaError('INFERENCE_FAILED: Incomplete input.');
    const input = wave(padded, false);
    let peak = 1;
    for (let i = 0; i < count; i++) {
      if (!(i % 262144)) {
        await yieldTurn();
        signal.throwIfAborted();
      }
      const value = dry[i * 2]!;
      if (!Number.isFinite(value) || value !== dry[i * 2 + 1])
        throw new MediaError(
          'UNSUPPORTED_LAYOUT: Expected identical finite mono channels.',
        );
      peak = Math.max(peak, Math.abs(value));
    }
    for (let i = 0; i < count; i++) {
      if (!(i % 262144)) {
        await yieldTurn();
        signal.throwIfAborted();
      }
      input.writeInt16LE(Math.round((dry[i * 2]! / peak) * 32767), 44 + 2 * i);
    }
    const folder = await mkdtemp(join(await control.scratch(), 'denoise-'));
    const out = join(folder, 'wet');
    const speech = join(folder, 'speech.wav');
    await mkdir(out);
    await writeFile(speech, input, { flag: 'wx', signal });
    try {
      await runMediaTool(
        python,
        [
          '-I',
          '-B',
          '-c',
          launch,
          String(limit),
          binary,
          '-D',
          '-o',
          out,
          ...(model ? ['-m', model] : []),
          speech,
        ],
        1048576,
        600000,
        { signal, onDiagnostics() {} },
      );
    } catch (cause) {
      signal.throwIfAborted();
      checkRenderBudget();
      const detail = cause instanceof Error ? cause.message : String(cause);
      if (
        (cause as NodeJS.ErrnoException | undefined)?.code ===
          'SCRATCH_BUDGET_EXCEEDED' ||
        /budget|file too large|timed out/i.test(detail)
      )
        throw new MediaError('BUDGET: ' + detail, { cause });
      throw new MediaError(
        local
          ? 'MODEL_INVALID: DeepFilterNet could not process the selected local model. ' +
              detail
          : 'INFERENCE_FAILED: DeepFilterNet processing failed. ' + detail,
        { cause },
      );
    }
    const [after, localAfter] = await discoverAudioBackends(
      signal,
      true,
      local,
    );
    if (
      after?.state !== 'available' ||
      after.sha256 !== engine.sha256 ||
      (local && localAfter?.modelSha256 !== modelSha256) ||
      binary !== process.env.OPENCUT_DEEPFILTER ||
      (local && model !== process.env.OPENCUT_DEEPFILTER_MODEL)
    )
      throw new MediaError(
        'STALE_INPUT: DeepFilterNet identity changed during inference.',
      );
    // -D removes the STFT and lookahead delay. Do not shift the result again.
    const wet = wetSamples(
      await readFile(join(out, 'speech.wav'), { signal }),
      padded,
    );
    const mixed = wave(count, true);
    for (let i = 0; i < count; i++) {
      if (!(i % 262144)) {
        await yieldTurn();
        signal.throwIfAborted();
      }
      const value =
        (1 - strength) * dry[2 * i]! +
        strength * (wet.readInt16LE(i * 2) / 32767) * peak;
      if (!Number.isFinite(Math.fround(value)))
        throw new MediaError('INFERENCE_FAILED: Non-finite blend.');
      mixed.writeFloatLE(value, 44 + 8 * i);
      mixed.writeFloatLE(value, 48 + 8 * i);
    }
    const path = join(folder, 'aligned.wav');
    await writeFile(path, mixed, { flag: 'wx', signal });
    signal.throwIfAborted();
    control.denoiseReports?.push({
      stageId: effect.id ?? null,
      backend: effect.backend,
      version: engine.version,
      executableSha256: engine.sha256,
      modelId,
      modelSha256,
      strength,
      inputSamples: count,
      outputSamples: count,
      delaySamples: 0,
      compensatedSamples: padded - wet.length / 2,
      channels: 1,
      applied: true,
    });
    return path;
  } catch (cause) {
    signal.throwIfAborted();
    const message = cause instanceof Error ? cause.message : String(cause);
    const budget =
      (cause as NodeJS.ErrnoException | undefined)?.code ===
        'SCRATCH_BUDGET_EXCEEDED' || /budget/i.test(message);
    const diagnostic =
      budget && !message.startsWith('BUDGET:')
        ? 'BUDGET: ' + message
        : /^(MODEL_MISSING|MODEL_INVALID|MODEL_INCOMPATIBLE|UNAVAILABLE|UNSUPPORTED_LAYOUT|INVALID_REQUEST|INFERENCE_FAILED|STALE_INPUT|BUDGET):/.test(
              message,
            )
          ? message
          : 'INFERENCE_FAILED: ' + message;
    throw Object.assign(new MediaError(diagnostic, { cause }), {
      stageId: effect.id,
    });
  }
}
