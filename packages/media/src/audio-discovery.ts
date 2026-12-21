import { lstat, access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { separatorPath, separatorStore } from './separator-store.js';
import {
  separationCatalog,
  stemDurationLimit,
  separatorAdapters,
  type SeparationProfile,
} from './separation.js';
import { stemModels, workerRates } from './stem-worker.js';
import { declipVersion } from './declip.js';
import { fingerprintSourceFile } from './source-integrity.js';
import { runMediaTool } from './process.js';

export interface AudioCapability {
  id: string;
  state: 'available' | 'unavailable' | 'incompatible' | 'unverified';
  reason: string;
  version: string | null;
  sha256: string | null;
  license: string | null;
  formats: string[];
  layouts: string[];
  limits: Record<string, number>;
  separation?: SeparationProfile;
  domain?: SeparationProfile['domains'][number];
  sampleRatesHz?: number[];
  modelId?: string;
  modelSha256?: string | null;
  filters?: string[];
  libraries?: Record<string, string | null>;
}
function entry(id: string): AudioCapability {
  return {
    id,
    state: 'unavailable',
    reason: 'No authorized local resource found.',
    version: null,
    sha256: null,
    license: null,
    formats: [],
    layouts: [],
    limits: {},
  };
}
async function executable(name: string, signal: AbortSignal) {
  const candidates = isAbsolute(name)
    ? [name]
    : (process.env.PATH ?? '')
        .split(delimiter)
        .filter(isAbsolute)
        .map((directory) => join(directory, name));
  for (const path of candidates) {
    signal.throwIfAborted();
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return await realpath(path);
    } catch {
      signal.throwIfAborted();
    }
  }
  return undefined;
}
async function digest(path: string, signal: AbortSignal) {
  const info = await stat(path);
  if (!info.isFile() || info.size > 1073741824)
    throw new Error('Expected a regular file of at most 1 GiB.');
  return (await fingerprintSourceFile(path, signal)).sha256;
}
export async function discoverAudioBackends(
  signal: AbortSignal,
  neuralOnly = false,
  includeLocal = true,
): Promise<AudioCapability[]> {
  const results: AudioCapability[] = [];
  const probe = async (binary: string, args: string[]) =>
    (
      await runMediaTool(binary, args, 1048576, 5000, {
        signal,
        onDiagnostics() {},
      })
    )
      .toString()
      .trim();
  for (const id of neuralOnly
    ? ['deepfilternet']
    : ['ffmpeg', 'ffprobe', 'deepfilternet']) {
    const item = entry(id);
    results.push(item);
    const neural = id === 'deepfilternet';
    const name = neural ? process.env.OPENCUT_DEEPFILTER : id;
    if (!name || (neural && !isAbsolute(name))) {
      item.reason =
        'OPENCUT_DEEPFILTER must name an authorized absolute executable.';
      continue;
    }
    try {
      const path = await executable(name, signal);
      if (!path) continue;
      item.sha256 = await digest(path, signal);
      const version = await probe(neural ? name : id, [
        neural ? '--version' : '-version',
      ]);
      item.version = version.split('\n')[0] ?? null;
      if (
        !item.version ||
        !(
          neural ? /deep[-_ ]?filter/i : new RegExp('^' + id + ' version', 'i')
        ).test(item.version)
      ) {
        item.state = 'incompatible';
        item.reason = 'Unexpected executable version response.';
        continue;
      }
      item.state = 'available';
      item.reason = 'Local executable answered its version probe.';
      if (neural) {
        item.modelId = 'builtin';
        item.modelSha256 = item.sha256;
        item.formats = ['pcm_s16le'];
        item.layouts = ['mono'];
        item.domain = 'speech';
        item.sampleRatesHz = [48000];
        item.limits = {
          sampleRateHz: 48000,
          maxDurationSeconds: 600,
          defaultStrength: 0.35,
          minStrength: 0,
          maxStrength: 1,
        };
        item.reason =
          'Embedded model identified by executable digest. Version probe only. Mono inference.';
        const python = process.env.OPENCUT_AUDIO_PYTHON;
        if (!/\b0\.5\.6\b/.test(item.version)) {
          item.state = 'incompatible';
          item.reason = 'Expected DeepFilterNet 0.5.6.';
        } else if (
          !python ||
          !isAbsolute(python) ||
          !(await executable(python, signal))
        ) {
          item.state = 'unavailable';
          item.reason = 'Bounded inference requires OPENCUT_AUDIO_PYTHON.';
        }
      } else if (id === 'ffmpeg') {
        const listing = await probe(id, ['-hide_banner', '-filters']);
        item.filters = Array.from(
          listing.matchAll(/^\s*[.A-Z]{3,}\s+([\w]+)\s+\S*A\S*\s+/gm),
          (match) => match[1]!,
        ).sort();
        if (!item.filters.length) {
          item.state = 'unverified';
          item.reason = 'Could not establish the audio filter inventory.';
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      item.state = item.sha256 ? 'unverified' : 'unavailable';
      item.reason = error instanceof Error ? error.message : String(error);
    }
  }
  if (neuralOnly && !includeLocal) return results;
  const local = entry('deepfilternet-local');
  results.push(local);
  const embedded = results.find((item) => item.id === 'deepfilternet')!;
  local.modelId = 'local';
  local.version = embedded.version;
  local.domain = 'speech';
  local.formats = embedded.formats;
  local.layouts = embedded.layouts;
  local.limits = embedded.limits;
  if (embedded.sampleRatesHz) local.sampleRatesHz = embedded.sampleRatesHz;
  const model = process.env.OPENCUT_DEEPFILTER_MODEL;
  if (model && isAbsolute(model)) {
    try {
      local.modelSha256 = local.sha256 = await digest(model, signal);
      local.modelId = 'local';
      local.state =
        local.sha256 === stemModels.htdemucs.sha256
          ? 'incompatible'
          : 'unverified';
      local.reason =
        local.state === 'incompatible'
          ? 'The configured file matches the HTDemucs checkpoint.'
          : 'File hashed. DeepFilterNet compatibility requires a separate inference check.';
    } catch (error) {
      signal.throwIfAborted();
      local.reason = error instanceof Error ? error.message : String(error);
    }
  } else local.reason = 'OPENCUT_DEEPFILTER_MODEL is unset or not absolute.';
  if (neuralOnly) return results;
  const decoder = results.find((item) => item.id === 'ffmpeg');
  results.push({
    ...entry('declip'),
    version: declipVersion,
    state: decoder?.state ?? 'unavailable',
    reason:
      decoder?.state === 'available'
        ? 'Local bidirectional waveform prediction with FFmpeg PCM decoding.'
        : 'PCM decoder availability could not be established.',
    formats: ['pcm_f32le'],
    layouts: ['mono', 'stereo'],
    sampleRatesHz: [48000],
    limits: {
      maxDurationSeconds: 600,
      maxRegions: 65536,
      minRepairMs: 0.1,
      maxRepairMs: 10,
    },
  });
  for (const [id, filters] of [
    ['enhance', ['aformat', 'atrim']],
    ['tone', ['equalizer', 'lowshelf', 'highshelf']],
    ['level', ['aeval']],
  ] as const) {
    const missing = filters.filter((name) => !decoder?.filters?.includes(name));
    const available = decoder?.state === 'available' && !missing.length;
    results.push({
      ...entry(id),
      version: 'enhance-48k-v1',
      sha256: decoder?.sha256 ?? null,
      state: available
        ? 'available'
        : decoder?.state === 'available'
          ? 'incompatible'
          : (decoder?.state ?? 'unavailable'),
      reason: available
        ? 'Local 48 kHz clip and stem processing. Optional restoration backends are probed separately.'
        : `Cannot verify required FFmpeg filters ${missing.join(', ')}.`,
      formats: ['pcm_f32le'],
      layouts: ['mono', 'stereo'],
      sampleRatesHz: [48000],
      filters: [...filters],
      limits: {
        maxDurationSeconds: 600,
        ...(id === 'level'
          ? { maxKeys: 128, defaultTargetLufs: -23, defaultMaxGainDb: 6 }
          : id === 'tone'
            ? { maxBands: 12 }
            : { defaultStrength: 0.35 }),
      },
    });
  }
  for (const id of ['bandit-v2', 'htdemucs'] as const) {
    const bandit = id === 'bandit-v2';
    const python = bandit
      ? process.env.OPENCUT_DIALOGUE_PYTHON
      : process.env.OPENCUT_AUDIO_PYTHON;
    const libraries: Record<string, string | null> = {};
    if (python && isAbsolute(python)) {
      try {
        const script =
          'import importlib.metadata as m,json,sys\nd={"python":sys.version.split()[0]}\nfor n in ("torch","torchaudio","demucs","numpy","soundfile","eluate"):\n try: d[n]=m.version(n)\n except m.PackageNotFoundError: d[n]=None\nprint(json.dumps(d))';
        Object.assign(
          libraries,
          JSON.parse(await probe(python, ['-I', '-B', '-c', script])),
        );
      } catch {
        signal.throwIfAborted();
      }
    }
    const item = entry(id);
    results.push(item);
    item.libraries = libraries;
    item.version = libraries[bandit ? 'eluate' : 'demucs'] ?? null;
    item.domain = stemModels[id].domain;
    item.sampleRatesHz = [...workerRates];
    item.modelId = stemModels[id].modelId;
    item.layouts = ['mono', 'stereo'];
    item.formats = ['pcm_f32le'];
    item.license = bandit ? 'CC-BY-SA-4.0' : null;
    item.limits = { maxDurationSeconds: stemDurationLimit() };
    item.separation = separationCatalog.find((profile) => profile.id === id)!;
    try {
      const path = separatorPath(id);
      if (!(await lstat(path)).isFile())
        throw new Error('Expected regular checkpoint.');
      item.modelSha256 = item.sha256 = await digest(path, signal);
      const valid = item.sha256 === stemModels[id].sha256;
      const incompatible = ['torch', 'torchaudio'].some(
        (name) => libraries[name] && libraries[name]?.split('+')[0] !== '2.8.0',
      );
      if (
        !valid ||
        incompatible ||
        (item.version && item.version !== stemModels[id].version)
      ) {
        item.state = 'incompatible';
        item.reason =
          'Checkpoint digest or library version differs from the expected release.';
      } else if (
        !item.version ||
        !libraries['torch'] ||
        !libraries['torchaudio']
      ) {
        item.reason =
          'Required libraries were not discovered in the authorized Python runtime.';
      } else {
        item.state = 'available';
        item.reason = `Pinned local checkpoint and package versions found for ${stemModels[id].domain}. This probe does not run inference or establish isolation quality.`;
      }
    } catch (error) {
      signal.throwIfAborted();
      item.reason = error instanceof Error ? error.message : String(error);
    }
  }
  for (const { model, probe } of separatorAdapters) {
    const item = entry(model.id);
    results.push(item);
    item.license = model.license;
    item.sampleRatesHz = [...workerRates];
    item.formats = ['pcm_f32le'];
    item.layouts = ['mono', 'stereo'];
    item.limits = { maxDurationSeconds: stemDurationLimit() };
    item.version = model.version;
    item.modelId = model.modelId;
    item.separation = model;
    const status = await separatorStore(model.id).inspect(signal);
    if (status.status !== 'verified') {
      item.reason = 'Local checkpoint is ' + status.status + '.';
      continue;
    }
    item.modelSha256 = item.sha256 = model.sha256;
    try {
      const devices = await probe(signal);
      item.separation = {
        ...model,
        devices: model.devices.filter((d) => devices.includes(d)),
      };
      if (item.separation.devices.length) {
        item.state = 'available';
        item.reason = 'Verified checkpoint and compatible local worker.';
      } else item.reason = 'No compatible local device.';
    } catch {
      signal.throwIfAborted();
      item.reason = 'Local worker probe failed.';
    }
  }
  for (const profile of separationCatalog) {
    const known = results.find((item) => item.id === profile.id);
    if (known) known.separation ??= profile;
    else
      results.push({
        ...entry(profile.id),
        license: profile.license,
        separation: profile,
        reason: 'Candidate only. No pinned checkpoint and worker registered.',
      });
  }
  signal.throwIfAborted();
  return results;
}
