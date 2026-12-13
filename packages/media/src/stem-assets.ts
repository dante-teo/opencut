import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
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
import { inferStem } from './stem-io.js';
import { stemModels, type StemBackend } from './stem-worker.js';
import { accountRenderBytes, checkRenderBudget } from './render-budget.js';
import type { Stats } from 'node:fs';

const roles = ['voice', 'accompaniment'] as const;
const algorithm = 'opencut-stems-v1';
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stemId = (source: string, model: string, role: string) =>
  `${role}-${hash([algorithm, source, model, role]).slice(0, 32)}`;

/** Resolve possible provider IDs from the original alone, even while bypassed. */
export function possibleStemIds(sourceSha256: string) {
  return Object.values(stemModels).flatMap((model) =>
    roles.map((role) => stemId(sourceSha256, model.sha256, role)),
  );
}

function header(frames: number, channels: number, rate: number) {
  const data = Buffer.alloc(56);
  const bytes = frames * channels * 4;
  data.write('RIFF', 0);
  data.writeUInt32LE(bytes + 48, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(3, 20);
  data.writeUInt16LE(channels, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * channels * 4, 28);
  data.writeUInt16LE(channels * 4, 32);
  data.writeUInt16LE(32, 34);
  data.write('fact', 36);
  data.writeUInt32LE(4, 40);
  data.writeUInt32LE(frames, 44);
  data.write('data', 48);
  data.writeUInt32LE(bytes, 52);
  return data;
}

// Look for a common integer lag in the differentiated signal. A periodic or
// weak correlation cannot establish delay and must not move the source clock.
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
  if (delay > 0) {
    voice.copyWithin(0, delay * stride);
    voice.fill(0, voice.length - delay * stride);
  } else if (delay < 0) {
    voice.copyWithin(-delay * stride, 0, voice.length + delay * stride);
    voice.fill(0, 0, -delay * stride);
  }
  return {
    delaySamples: reliable ? delay : null,
    compensatedSamples: delay,
    alignmentCorrelation: best.score,
  };
}

export interface StemJob {
  path: string;
  index: number;
  channels: number;
  rate: number;
  duration: number;
  backend: StemBackend;
  revisionId: string;
  sourceSha256: string;
  destination: string;
  memory: number;
  maxTempBytes: number;
  signal: AbortSignal;
  verifyInputs: () => Promise<void>;
}

export async function separateStems(job: StemJob) {
  const {
    path,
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
  const model = stemModels[backend];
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
  if (duration > 600)
    throw new Error('DURATION_LIMIT: Source exceeds 600 seconds.');
  if (Math.max(0, duration - 1) * rate * channels * 8 + 112 > job.maxTempBytes)
    throw new Error('BUDGET: Stem WAVs exceed the storage budget.');
  const { mix, voice, frames } = await inferStem(
    path,
    index,
    channels,
    rate,
    duration,
    backend,
    memory,
    signal,
  );
  const timing = await alignment(mix, voice, frames, channels, signal);
  const accompaniment = Buffer.allocUnsafe(mix.length);
  let originalEnergy = 0,
    vocalEnergy = 0,
    backingEnergy = 0,
    cross = 0,
    errorEnergy = 0;
  for (let i = 0; i < mix.length; i += 4) {
    if (i % 1048576 === 0) {
      await yieldTurn();
      signal.throwIfAborted();
    }
    const x = mix.readFloatLE(i),
      v = voice.readFloatLE(i),
      a = Math.fround(x - v);
    if (!Number.isFinite(x) || !Number.isFinite(v) || !Number.isFinite(a))
      throw new Error('Nonfinite stem sample.');
    accompaniment.writeFloatLE(a, i);
    originalEnergy += x * x;
    vocalEnergy += v * v;
    backingEnergy += a * a;
    cross += v * a;
    errorEnergy += (x - (v + a)) ** 2;
  }
  const count = frames * channels;
  const wav = header(frames, channels, rate);
  const buffers = [voice, accompaniment];
  const stems = roles.map((role, i) => {
    const energy = i === 0 ? vocalEnergy : backingEnergy;
    const other = i === 0 ? backingEnergy : vocalEnergy;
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
      id: stemId(sourceSha256, model.sha256, role),
      role,
      path: `${role}.wav`,
      sha256: createHash('sha256')
        .update(wav)
        .update(buffers[i]!)
        .digest('hex'),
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
    version: 1,
    algorithm,
    revisionId,
    sourceSha256,
    streamIndex: index,
    domain: model.domain,
    backend,
    modelId: model.modelId,
    modelSha256: model.sha256,
    backendVersion: model.version,
    sampleRateHz: rate,
    channels,
    sampleCount: frames,
    ...timing,
    stems,
    reconstructionResidualDbfs: errorEnergy
      ? 10 * Math.log10(errorEnergy / count)
      : null,
    exactReconstruction: errorEnergy === 0,
    limitations: [
      'Accompaniment is the decoded source minus the aligned model estimate. Reconstruction does not establish isolation.',
      'Leakage is shared linear energy, including intentional correlation. Zero projection or missing energy gives null. Loss needs independent clean references.',
      'Presence and confidence describe estimated output energy, not verified semantic content. Zero RMS and exact zero residual use null dBFS.',
      'Delay uses a bounded common-channel correlation search. Null indicates insufficient evidence and leaves the native alignment unchanged.',
    ],
  };
  const manifest = { ...body, manifestId: hash(body) };
  const json = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  const bytes = 2 * (wav.length + mix.length) + json.length;
  if (bytes > job.maxTempBytes)
    throw new Error('BUDGET: Stem assets exceed the storage budget.');
  accountRenderBytes(bytes);
  signal.throwIfAborted();
  const scratch = await mkdtemp(join(dirname(destination), '.opencut-stems-'));
  const published: string[] = [];
  let owned: Stats | undefined;
  try {
    for (const [i, name] of [
      'voice.wav',
      'accompaniment.wav',
      'manifest.json',
    ].entries()) {
      const file = await open(join(scratch, name), 'wx', 0o600);
      try {
        for (const data of i === 2 ? [json] : [wav, buffers[i]!]) {
          signal.throwIfAborted();
          await file.writeFile(data, { signal });
        }
        await file.sync();
      } finally {
        await file.close();
      }
    }
    await job.verifyInputs();
    checkRenderBudget();
    signal.throwIfAborted();
    await mkdir(destination, { mode: 0o700 });
    owned = await lstat(destination);
    if (!owned.isDirectory())
      throw new Error('STALE_INPUT: Destination changed during publication.');
    for (const name of ['voice.wav', 'accompaniment.wav', 'manifest.json']) {
      if (name === 'manifest.json') {
        await job.verifyInputs();
        checkRenderBudget();
      }
      signal.throwIfAborted();
      const directory = await lstat(destination);
      if (directory.dev !== owned.dev || directory.ino !== owned.ino)
        throw new Error('STALE_INPUT: Destination changed during publication.');
      const output = join(destination, name);
      await link(join(scratch, name), output);
      published.push(output);
    }
    await verifyStemManifest(
      join(destination, 'manifest.json'),
      manifest.manifestId,
      sourceSha256,
      signal,
    );
    await job.verifyInputs();
    checkRenderBudget();
    signal.throwIfAborted();
    return { manifest, bytes };
  } catch (error) {
    for (const file of published.reverse()) {
      const original = join(scratch, file.slice(destination.length + 1));
      try {
        const staged = await lstat(original);
        const current = await lstat(file);
        if (current.dev === staged.dev && current.ino === staged.ino)
          await unlink(file);
      } catch {
        /* Leave missing or replaced entries alone. */
      }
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
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export type StemManifest = Awaited<
  ReturnType<typeof separateStems>
>['manifest'];

export async function verifyStemManifest(
  path: string,
  expected: string,
  sourceSha256: string,
  signal?: AbortSignal,
): Promise<StemManifest> {
  signal?.throwIfAborted();
  const stale = () =>
    new Error('STALE_INPUT: Stem manifest, source or WAV identity changed.');
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let manifest: Awaited<ReturnType<typeof separateStems>>['manifest'];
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
    body.version !== 1 ||
    body.algorithm !== algorithm ||
    body.sourceSha256 !== sourceSha256 ||
    typeof body.backend !== 'string' ||
    !Object.hasOwn(stemModels, body.backend)
  )
    throw stale();
  const model = stemModels[body.backend];
  if (
    body.modelSha256 !== model.sha256 ||
    body.modelId !== model.modelId ||
    body.domain !== model.domain ||
    body.backendVersion !== model.version ||
    !Array.isArray(body.stems) ||
    body.stems.length !== 2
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
    sampleCount > sampleRateHz * 600
  )
    throw stale();
  const wav = header(sampleCount, channels, sampleRateHz);
  for (const [i, role] of roles.entries()) {
    const stem = body.stems[i];
    if (
      !stem ||
      stem.role !== role ||
      stem.path !== `${role}.wav` ||
      stem.id !== stemId(sourceSha256, model.sha256, role) ||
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
    const info = await lstat(input);
    if (!info.isFile() || info.size !== wav.length + sampleCount * channels * 4)
      throw stale();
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
        for (let j = 0; j < size; j += 4)
          if (!Number.isFinite(block.readFloatLE(j))) throw stale();
        digest.update(block.subarray(0, size));
        offset += size;
      }
      const current = await lstat(input);
      if (
        digest.digest('hex') !== stem.sha256 ||
        current.dev !== opened.dev ||
        current.ino !== opened.ino ||
        current.size !== opened.size ||
        current.ctimeMs !== opened.ctimeMs
      )
        throw stale();
    } finally {
      await handle.close();
    }
  }
  return manifest;
}
