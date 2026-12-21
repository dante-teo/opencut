import { waveHeader } from './wave.js';
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  type FileHandle,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  rm,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { AcceleratorError, type openStemWorker } from './stem-io.js';
import { inferWindows, windowLayout } from './stem-windows.js';
import { LRUCache } from 'lru-cache';
import { stemModels, workerRates } from './stem-worker.js';
import {
  accountRenderBytes,
  checkRenderBudget,
  withRenderBudget,
} from './render-budget.js';

import {
  legacyRoles,
  separatorAdapters,
  pinnedSeparators,
  validateRoles,
  type PinnedSeparator,
  type SeparationDevice,
  type SeparationPreferences,
} from './separation.js';
const namedAlgorithm = 'opencut-stems-v2';
const algorithm = 'opencut-stems-v1';
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stemId = (source: string, model: string, role: string, method: string) =>
  `${role}-${hash([method, source, model, role]).slice(0, 32)}`;

export function possibleStemIds(sourceSha256: string) {
  return pinnedSeparators.flatMap((model) =>
    model.roles.map((role) =>
      stemId(
        sourceSha256,
        model.sha256,
        role,
        Object.hasOwn(stemModels, model.id) ? algorithm : namedAlgorithm,
      ),
    ),
  );
}

async function alignment(
  mix: Buffer,
  voice: Buffer,
  frames: number,
  channels: number,
  signal: AbortSignal,
) {
  const span = Math.min(256, Math.floor(frames / 8));
  const stride = channels * 4;
  const step = Math.max(1, Math.ceil(frames / 8192));
  const scores: { lag: number; score: number }[] = [];
  for (let lag = -span; lag <= span; lag++) {
    if (lag % 32 === 0) {
      await yieldTurn();
      signal.throwIfAborted();
    }
    let xy = 0,
      xx = 0,
      yy = 0;
    for (let i = span + 1; i < frames - span; i += step) {
      for (let c = 0; c < channels; c++) {
        const a = i * stride + c * 4,
          b = a + lag * stride;
        const x = mix.readFloatLE(a) - mix.readFloatLE(a - stride);
        const y = voice.readFloatLE(b) - voice.readFloatLE(b - stride);
        xy += x * y;
        xx += x * x;
        yy += y * y;
      }
    }
    scores.push({ lag, score: xx * yy > 0 ? xy / Math.sqrt(xx * yy) : 0 });
  }
  scores.sort((a, b) => b.score - a.score || Math.abs(a.lag) - Math.abs(b.lag));
  const best = scores[0]!;
  const rival = scores.find(({ lag }) => Math.abs(lag - best.lag) > 2);
  const reliable =
    frames >= 1024 &&
    Math.abs(best.lag) < span &&
    best.score >= 0.45 &&
    best.score - (rival?.score ?? 0) >= 0.12;
  const delay = reliable ? best.lag : 0;
  compensate(voice, delay, stride);
  return {
    delaySamples: reliable ? delay : null,
    compensatedSamples: delay,
    alignmentCorrelation: best.score,
  };
}

function compensate(voice: Buffer, delay: number, stride: number) {
  if (delay > 0) {
    voice.copyWithin(0, delay * stride);
    voice.fill(0, voice.length - delay * stride);
  } else if (delay < 0) {
    voice.copyWithin(-delay * stride, 0, voice.length + delay * stride);
    voice.fill(0, 0, -delay * stride);
  }
}
export interface StemJob {
  path: string;
  index: number;
  channels: number;
  rate: number;
  duration: number;
  backend: string;
  domain?: SeparationPreferences['domain'];
  device?: SeparationDevice;
  allowCpuFallback?: boolean;
  quality?: 'fast' | 'balanced' | 'high';
  performance?: 'speed' | 'memory' | 'balanced' | 'quality';
  allowNonCommercial?: boolean;
  revisionId: string;
  sourceSha256: string;
  destination: string;
  memory: number;
  maxTempBytes: number;
  signal: AbortSignal;
  onProgress?: (fraction: number) => void;
  verifyInputs: () => Promise<void>;
}

const cache = new LRUCache<string, { path: string; id: string; bytes: number }>(
  { max: 64 },
);
export type SeparatorAdapter = { model: PinnedSeparator } & (
  | { open: typeof openStemWorker }
  | {
      infer: (job: Readonly<StemJob>) => Promise<{
        mix: Buffer;
        frames: number;
        outputs: ReadonlyMap<string, Buffer>;
      }>;
    }
);

export async function separateStems(
  job: StemJob,
  adapter: SeparatorAdapter | undefined = separatorAdapters.find(
    (item) => item.model.id === job.backend,
  ),
) {
  if (
    !job.allowCpuFallback ||
    !job.device ||
    job.device === 'cpu' ||
    !adapter?.model.devices.includes('cpu')
  )
    return runSeparation(job, adapter);
  let progress = -1;
  const onProgress = (value: number) => {
    if (value > progress) {
      progress = value;
      job.onProgress?.(value);
    }
  };
  try {
    return await runSeparation({ ...job, onProgress }, adapter);
  } catch (error) {
    job.signal.throwIfAborted();
    if (!(error instanceof AcceleratorError)) throw error;
    return runSeparation({ ...job, onProgress, device: 'cpu' }, adapter);
  }
}

async function runSeparation(
  job: StemJob,
  adapter: SeparatorAdapter | undefined,
) {
  const {
    index,
    channels,
    rate,
    duration,
    backend,
    revisionId,
    sourceSha256,
    destination,
    memory,
    signal,
  } = job;
  signal.throwIfAborted();
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    !Number.isSafeInteger(job.maxTempBytes) ||
    job.maxTempBytes < 0 ||
    !Number.isSafeInteger(memory) ||
    memory <= 0 ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    ![1, 2].includes(channels) ||
    !Number.isSafeInteger(rate) ||
    rate < 8000 ||
    rate > 96000 ||
    (adapter && !adapter.model.domains.length)
  )
    throw new Error('INVALID_REQUEST: Invalid separator dimensions or domain.');
  const legacy = Object.hasOwn(stemModels, backend);
  if (adapter ? legacy || adapter.model.id !== backend : !legacy)
    throw new Error('UNAVAILABLE: Unknown separator or conflicting adapter.');
  if ((!adapter || 'open' in adapter) && !workerRates.includes(rate))
    throw new Error('UNSUPPORTED: Unsupported separator sample rate.');
  const model =
    adapter?.model ?? pinnedSeparators.find((pin) => pin.id === backend)!;
  if (!/^[a-f0-9]{64}$/.test(model.sha256))
    throw new Error('UNAVAILABLE: Invalid model pin.');
  const roles = adapter?.model.roles ?? legacyRoles;
  validateRoles(roles);
  if (adapter?.model.commercial === 'non-commercial' && !job.allowNonCommercial)
    throw new Error('UNSUPPORTED: Non-commercial separator.');
  if (!(adapter?.model.devices ?? ['cpu']).includes(job.device ?? 'cpu'))
    throw new Error('UNSUPPORTED: Invalid device.');
  const domain = job.domain === undefined ? model.domains[0]! : job.domain;
  if (!model.domains.includes(domain))
    throw new Error('INVALID_REQUEST: Unsupported separator domain.');

  const method = adapter ? namedAlgorithm : algorithm;
  try {
    await lstat(destination);
    throw Object.assign(new Error('Output directory already exists.'), {
      code: 'EEXIST',
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!(await lstat(dirname(destination))).isDirectory())
    throw new Error('Expected an existing output parent directory.');
  const stride = channels * 4;
  const minimum = Math.max(0, duration - 1) * rate * stride;
  if (minimum + 48 > 0xffffffff)
    throw new Error('DURATION_LIMIT: Source exceeds WAV capacity.');
  if ((minimum + 56) * roles.length > job.maxTempBytes)
    throw new Error('BUDGET: Stem WAVs exceed the storage budget.');
  const buffered = adapter && 'infer' in adapter ? adapter : undefined;
  const { reserved } = windowLayout(job, model);
  const required = buffered
    ? (roles.length + 1) * Math.ceil((duration + 1) * rate) * stride
    : reserved + model.minimumMiB * 1048576;
  if (!(required <= memory))
    throw new Error('BUDGET: Worker buffers exceed the memory budget.');
  const key = hash([
    method,
    sourceSha256,
    index,
    channels,
    rate,
    duration,
    domain,
    model,
    job.device,
    job.performance,
    job.quality,
  ]);
  const scratch = await mkdtemp(join(dirname(destination), '.opencut-stems-'));
  try {
    job.onProgress?.(0);
    signal.throwIfAborted();
    async function* blocks() {
      if (!buffered) {
        yield* inferWindows(
          job,
          model,
          adapter && 'open' in adapter ? adapter.open : undefined,
          adapter
            ? undefined
            : async (mix, voice, n) => {
                if (!frames)
                  timing = await alignment(mix, voice, n, channels, signal);
                else compensate(voice, timing.compensatedSamples, channels * 4);
              },
        );
        return;
      }
      const {
        mix,
        frames: inputFrames,
        outputs,
      } = await buffered.infer({ ...job, domain });
      signal.throwIfAborted();
      if (
        !Number.isSafeInteger(inputFrames) ||
        inputFrames <= 0 ||
        !Buffer.isBuffer(mix) ||
        mix.length !== inputFrames * stride
      )
        throw new Error('INFERENCE_FAILED: Invalid source dimensions.');
      if (outputs.size !== roles.length)
        throw new Error('INFERENCE_FAILED: Wrong stem count.');
      const buffers = roles.map((role) => {
        const pcm = outputs.get(role);
        if (!Buffer.isBuffer(pcm) || pcm.length !== mix.length)
          throw new Error('INFERENCE_FAILED: Missing or misaligned stem.');
        return pcm;
      });
      let remaining = memory;
      for (const allocation of new Set(
        [mix, ...buffers].map((data) => data.buffer),
      )) {
        remaining -= allocation.byteLength;
        if (remaining < 0)
          throw new Error('BUDGET: Worker buffers exceed the memory budget.');
      }
      yield { mix, buffers };
    }
    let frames = 0;
    let timing = {
      delaySamples: null as number | null,
      compensatedSamples: 0,
      alignmentCorrelation: 0,
    };
    const energies = roles.map(() => 0);
    let originalEnergy = 0,
      cross = 0,
      errorEnergy = 0;
    const entry = cache.get(key);
    if (entry && entry.bytes <= job.maxTempBytes) {
      const cached = await readManifest(
        entry.path,
        entry.id,
        sourceSha256,
        signal,
        [model],
        scratch,
      ).catch(async (error) => {
        signal.throwIfAborted();
        if (
          !['ENOENT', 'ELOOP', 'ENOTDIR'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          ) &&
          !(error instanceof Error && error.message.startsWith('STALE_INPUT:'))
        )
          throw error;
        for (const role of roles)
          await rm(join(scratch, role + '.wav'), { force: true });
      });
      signal.throwIfAborted();
      if (cached) {
        const { manifestId, ...body } = cached;
        body.revisionId = revisionId;
        const current = hash(body);
        return await publish(
          current === manifestId ? cached : { ...body, manifestId: current },
        );
      }
      cache.delete(key);
    }
    return await publish(await compute());
    async function compute() {
      const files: FileHandle[] = [];
      try {
        for (const role of roles) {
          const file = await open(join(scratch, role + '.wav'), 'wx+', 0o600);
          files.push(file);
          await file.writeFile(Buffer.alloc(56));
        }
        await withRenderBudget(
          { maxNativeBytes: buffered ? memory : memory - reserved, signal },
          async () => {
            for await (const { mix, buffers } of blocks()) {
              signal.throwIfAborted();
              const n = mix.length / stride;
              if (!adapter) {
                buffers.push(Buffer.allocUnsafe(mix.length));
              }
              frames += n;
              if (
                frames * stride + 48 > 0xffffffff ||
                (frames * stride + 56) * roles.length > job.maxTempBytes
              )
                throw new Error(
                  'BUDGET: Stem assets exceed the storage budget.',
                );
              for (let i = 0; i < mix.length; i += 4) {
                if (i % 1048576 === 0) {
                  await yieldTurn();
                  signal.throwIfAborted();
                }
                const x = mix.readFloatLE(i);
                if (!Number.isFinite(x))
                  throw new Error('Nonfinite source sample.');
                if (!adapter) {
                  const v = buffers[0]!.readFloatLE(i),
                    a = Math.fround(x - v);
                  buffers[1]!.writeFloatLE(a, i);
                  cross += v * a;
                }
                let sum = 0;
                for (let k = 0; k < buffers.length; k++) {
                  const sample = buffers[k]!.readFloatLE(i);
                  if (!Number.isFinite(sample))
                    throw new Error('Nonfinite stem sample.');
                  energies[k] = energies[k]! + sample * sample;
                  sum += sample;
                }
                originalEnergy += x * x;
                errorEnergy += (x - sum) ** 2;
              }
              for (const [i, file] of files.entries())
                await file.writeFile(buffers[i]!, { signal });
              job.onProgress?.(Math.min(0.99, frames / (duration * rate)));
              signal.throwIfAborted();
            }
          },
        );
        if (!frames || Math.abs(frames - duration * rate) > rate)
          throw new Error('INFERENCE_FAILED: Invalid source dimensions.');

        const wav = waveHeader(frames, channels, rate);
        const digests: string[] = [];
        for (const file of files) {
          await file.write(wav, 0, wav.length, 0);
          await file.sync();
          const digest = createHash('sha256');
          for await (const block of file.createReadStream({
            start: 0,
            autoClose: false,
          })) {
            signal.throwIfAborted();
            digest.update(block as Buffer);
          }
          digests.push(digest.digest('hex'));
        }
        return createManifest(
          job,
          model,
          domain,
          !!adapter,
          frames,
          timing,
          energies,
          originalEnergy,
          cross,
          errorEnergy,
          digests,
        );
      } finally {
        await Promise.all(files.map((file) => file.close()));
      }
    }
    async function publish(manifest: StemManifest) {
      const { stems } = manifest;
      const json = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
      const names = [...stems.map((stem) => stem.path), 'manifest.json'];
      if (json.length > 65536)
        throw new Error('BUDGET: Stem manifest exceeds 64 KiB.');
      const bytes =
        roles.length * (56 + manifest.sampleCount * stride) + json.length;
      if (bytes > job.maxTempBytes)
        throw new Error('BUDGET: Stem assets exceed the storage budget.');
      accountRenderBytes(bytes);
      signal.throwIfAborted();
      const published: string[] = [];
      let owned: Stats | undefined;
      try {
        const file = await open(join(scratch, 'manifest.json'), 'wx', 0o600);
        try {
          await file.writeFile(json, { signal });
          await file.sync();
        } finally {
          await file.close();
        }
        await job.verifyInputs();
        checkRenderBudget();
        signal.throwIfAborted();
        await mkdir(destination, { mode: 0o700 });
        owned = await lstat(destination);
        if (!owned.isDirectory())
          throw new Error(
            'STALE_INPUT: Destination changed during publication.',
          );
        for (const name of names) {
          if (name === 'manifest.json') {
            await job.verifyInputs();
            checkRenderBudget();
          }
          signal.throwIfAborted();
          const directory = await lstat(destination);
          if (directory.dev !== owned.dev || directory.ino !== owned.ino)
            throw new Error(
              'STALE_INPUT: Destination changed during publication.',
            );
          const output = join(destination, name);
          await link(join(scratch, name), output);
          published.push(output);
        }
        await verifyStemManifest(
          join(destination, 'manifest.json'),
          manifest.manifestId,
          sourceSha256,
          signal,
          adapter ? [adapter.model] : [],
        );
        await job.verifyInputs();
        checkRenderBudget();
        signal.throwIfAborted();
        job.onProgress?.(1);
        signal.throwIfAborted();
        cache.set(key, {
          path: join(destination, 'manifest.json'),
          id: manifest.manifestId,
          bytes,
        });
        return { manifest, bytes };
      } catch (error) {
        for (const file of published.reverse()) {
          const original = join(scratch, file.slice(destination.length + 1));
          try {
            const staged = await lstat(original);
            const current = await lstat(file);
            if (current.dev === staged.dev && current.ino === staged.ino)
              await unlink(file);
          } catch {}
        }
        const directory =
          owned && (await lstat(destination).catch(() => undefined));
        if (
          owned &&
          directory &&
          directory.dev === owned.dev &&
          directory.ino === owned.ino
        )
          await rmdir(destination).catch(() => {});
        throw error;
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function createManifest(
  job: StemJob,
  model: PinnedSeparator,
  domain: SeparationPreferences['domain'],
  named: boolean,
  frames: number,
  timing: Awaited<ReturnType<typeof alignment>>,
  energies: number[],
  originalEnergy: number,
  cross: number,
  errorEnergy: number,
  digests: string[],
) {
  const { sourceSha256, revisionId, index, backend, rate, channels } = job;
  const roles = model.roles;
  const count = frames * channels;
  const version = named ? 2 : 1;
  const method = named ? namedAlgorithm : algorithm;
  const stems = roles.map((role: string, i) => {
    const energy = energies[i]!;
    const other = named ? 0 : energies[1 - i]!;
    const fraction = energy / Math.max(originalEnergy, 1e-24);
    const projection = energy && other ? (cross * cross) / (energy * other) : 0;
    const state: 'absent' | 'ambiguous' | 'present' =
      energy <= count * 1e-14
        ? 'absent'
        : fraction < 0.001 ||
            fraction > 1.2 ||
            originalEnergy < count * 1e-12 ||
            projection > 0.5
          ? 'ambiguous'
          : 'present';
    return {
      id: stemId(sourceSha256, model.sha256, role, method),
      role,
      path: `${role}.wav`,
      sha256: digests[i]!,
      state,
      confidence:
        state === 'absent'
          ? 0.95
          : state === 'ambiguous'
            ? 0.2
            : 0.65 * (1 - Math.min(1, projection)),
      estimatedLeakageDb:
        projection > 0 ? 10 * Math.log10(Math.min(1, projection)) : null,
      estimatedLossDb: null,
      rmsDbfs: energy > 0 ? 10 * Math.log10(energy / count) : null,
    };
  });
  const body = {
    version,
    algorithm: method,
    revisionId,
    sourceSha256,
    streamIndex: index,
    domain,
    backend,
    modelId: model.modelId,
    modelSha256: model.sha256,
    backendVersion: model.version,
    ...(named && {
      purpose: model.purpose,
      device: job.device ?? 'cpu',
      quality: job.quality ?? 'balanced',
      performance: job.performance ?? 'balanced',
      license: model.license,
      commercial: model.commercial,
    }),
    sampleRateHz: rate,
    channels,
    sampleCount: frames,
    ...timing,
    stems,
    reconstructionResidualDbfs: errorEnergy
      ? 10 * Math.log10(errorEnergy / count)
      : null,
    exactReconstruction: errorEnergy === 0,
    limitations: named
      ? [
          ...(model.purpose === 'speakers'
            ? [
                'Two speaker identities are estimated by matching overlapping waveforms and voice autocorrelation. Long silence or similar voices can cause swaps.',
              ]
            : []),
          'Worker outputs must already be sample aligned. Energy and reconstruction do not establish isolation. Leakage and delay are unmeasured.',
        ]
      : [
          'Accompaniment is the decoded source minus the aligned model estimate. Reconstruction does not establish isolation.',
          'Leakage is shared linear energy, including intentional correlation. Zero projection or missing energy gives null. Loss needs independent clean references.',
          'Presence and confidence describe estimated output energy, not verified semantic content. Zero RMS and exact zero residual use null dBFS.',
          'Delay uses a bounded common-channel correlation search. Null indicates insufficient evidence and leaves the native alignment unchanged.',
        ],
  };
  const manifest = { ...body, manifestId: hash(body) };
  return manifest;
}
export type StemManifest = ReturnType<typeof createManifest>;
export async function verifyStemManifest(
  path: string,
  expected: string,
  sourceSha256: string,
  signal?: AbortSignal,
  registry: readonly PinnedSeparator[] = pinnedSeparators,
  onInput?: (path: string) => void,
): Promise<StemManifest> {
  return readManifest(
    path,
    expected,
    sourceSha256,
    signal,
    registry,
    undefined,
    onInput,
  );
}

async function readManifest(
  path: string,
  expected: string,
  sourceSha256: string,
  signal: AbortSignal | undefined,
  registry: readonly PinnedSeparator[],
  stage?: string,
  onInput?: (path: string) => void,
): Promise<StemManifest> {
  signal?.throwIfAborted();
  const stale = () =>
    new Error('STALE_INPUT: Stem manifest, source or WAV identity changed.');
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let manifest: StemManifest;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 65536) throw stale();
    const data = Buffer.alloc(info.size + 1);
    if ((await file.read(data, 0, data.length, 0)).bytesRead !== info.size)
      throw stale();
    try {
      manifest = JSON.parse(data.toString('utf8', 0, info.size));
    } catch {
      throw stale();
    }
  } finally {
    await file.close();
  }
  if (!manifest || typeof manifest !== 'object') throw stale();
  const { manifestId, ...body } = manifest;
  if (
    manifestId !== expected ||
    hash(body) !== expected ||
    ![1, 2].includes(body.version) ||
    body.algorithm !== (body.version === 1 ? algorithm : namedAlgorithm) ||
    body.sourceSha256 !== sourceSha256 ||
    typeof body.backend !== 'string' ||
    Object.hasOwn(stemModels, body.backend) !== (body.version === 1)
  )
    throw stale();
  const model = (body.version === 1 ? pinnedSeparators : registry).find(
    (m) => m.id === body.backend,
  );
  if (!model || !/^[a-f0-9]{64}$/.test(model.sha256)) throw stale();
  if (
    body.version === 2 &&
    (body.purpose !== model.purpose ||
      body.commercial !== model.commercial ||
      body.license !== model.license ||
      !body.device ||
      !model.devices.includes(body.device) ||
      !['fast', 'balanced', 'high'].includes(body.quality ?? '') ||
      !['speed', 'memory', 'quality', 'balanced'].includes(
        body.performance ?? '',
      ))
  )
    throw stale();
  const roles = body.version === 1 ? legacyRoles : model.roles;
  validateRoles(roles);
  if (
    body.modelSha256 !== model.sha256 ||
    body.modelId !== model.modelId ||
    !model.domains.includes(body.domain) ||
    body.backendVersion !== model.version ||
    !Array.isArray(body.stems) ||
    body.stems.length !== roles.length
  )
    throw stale();
  if (
    typeof body.revisionId !== 'string' ||
    !/^[a-f0-9]{64}$/.test(body.revisionId) ||
    !Number.isSafeInteger(body.streamIndex) ||
    body.streamIndex < 0
  )
    throw stale();
  const { delaySamples, compensatedSamples, alignmentCorrelation } = body;
  if (
    (delaySamples !== null &&
      (!Number.isSafeInteger(delaySamples) || Math.abs(delaySamples) >= 256)) ||
    compensatedSamples !== (delaySamples ?? 0) ||
    !Number.isFinite(alignmentCorrelation) ||
    Math.abs(alignmentCorrelation) > 1.000001
  )
    throw stale();
  if (
    typeof body.exactReconstruction !== 'boolean' ||
    (body.exactReconstruction
      ? body.reconstructionResidualDbfs !== null
      : !Number.isFinite(body.reconstructionResidualDbfs)) ||
    !Array.isArray(body.limitations) ||
    !body.limitations.length ||
    body.limitations.some((item) => typeof item !== 'string' || !item.trim())
  )
    throw stale();
  const { sampleCount, channels, sampleRateHz } = body;
  if (
    ![1, 2].includes(channels) ||
    !Number.isSafeInteger(sampleRateHz) ||
    sampleRateHz < 8000 ||
    sampleRateHz > 96000 ||
    !Number.isSafeInteger(sampleCount) ||
    sampleCount <= 0 ||
    sampleCount * channels * 4 + 48 > 0xffffffff
  )
    throw stale();
  for (const [i, role] of roles.entries()) {
    const stem = body.stems[i];
    if (
      !stem ||
      stem.role !== role ||
      stem.path !== `${role}.wav` ||
      stem.id !== stemId(sourceSha256, model.sha256, role, body.algorithm) ||
      typeof stem.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(stem.sha256)
    )
      throw stale();
    if (
      !['present', 'absent', 'ambiguous'].includes(stem.state) ||
      !Number.isFinite(stem.confidence) ||
      stem.confidence < 0 ||
      stem.confidence > 1 ||
      (stem.estimatedLeakageDb !== null &&
        (!Number.isFinite(stem.estimatedLeakageDb) ||
          stem.estimatedLeakageDb > 0)) ||
      stem.estimatedLossDb !== null ||
      (stem.rmsDbfs !== null && !Number.isFinite(stem.rmsDbfs))
    )
      throw stale();
    const input = join(dirname(path), stem.path);
    onInput?.(input);
    await verifyStemWave(
      input,
      stem.sha256,
      body,
      signal,
      stage ? join(stage, stem.path) : undefined,
    );
  }
  return manifest;
}

export async function verifyStemWave(
  input: string,
  sha256: string,
  {
    sampleCount,
    channels,
    sampleRateHz,
  }: Pick<StemManifest, 'sampleCount' | 'channels' | 'sampleRateHz'>,
  signal?: AbortSignal,
  outputPath?: string,
) {
  const stale = () =>
    new Error('STALE_INPUT: Stem WAV content or alignment changed.');
  const wav = waveHeader(sampleCount, channels, sampleRateHz);
  const info = await lstat(input);
  if (!info.isFile() || info.size !== wav.length + sampleCount * channels * 4)
    throw stale();
  let energy = 0;
  const handle = await open(
    input,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.dev !== info.dev ||
      opened.ino !== info.ino ||
      opened.size !== info.size
    )
      throw stale();
    const data = Buffer.alloc(wav.length);
    if (
      (await handle.read(data, 0, data.length, 0)).bytesRead !== wav.length ||
      !data.equals(wav)
    )
      throw stale();
    const output = outputPath ? await open(outputPath, 'wx', 0o600) : undefined;
    try {
      await output?.writeFile(data);
      const digest = createHash('sha256').update(data);
      const block = Buffer.allocUnsafe(262144);
      for (let offset = wav.length; offset < opened.size;) {
        signal?.throwIfAborted();
        const size = Math.min(block.length, opened.size - offset);
        let filled = 0;
        while (filled < size) {
          const { bytesRead } = await handle.read(
            block,
            filled,
            size - filled,
            offset + filled,
          );
          if (!bytesRead) throw stale();
          filled += bytesRead;
        }
        for (let j = 0; j < size; j += 4) {
          const value = block.readFloatLE(j);
          if (!Number.isFinite(value)) throw stale();
          energy += value * value;
        }
        digest.update(block.subarray(0, size));
        await output?.writeFile(block.subarray(0, size), { signal });
        offset += size;
      }
      const current = await lstat(input);
      if (
        digest.digest('hex') !== sha256 ||
        current.dev !== opened.dev ||
        current.ino !== opened.ino ||
        current.size !== opened.size ||
        current.ctimeMs !== opened.ctimeMs
      )
        throw stale();
      await output?.sync();
    } finally {
      await output?.close();
    }
  } finally {
    await handle.close();
  }
  return energy ? 10 * Math.log10(energy / (sampleCount * channels)) : null;
}
