import type { SeparatorAdapter } from './stem-assets.js';
import { probeSeparator, openStemWorker } from './stem-io.js';
import { stemModels } from './stem-worker.js';

export const separationDomains = [
  'speech',
  'singing',
  'music',
  'conversation',
  'film',
] as const;
export const separationPurposes = [
  'dialogue',
  'vocals',
  'instruments',
  'speakers',
] as const;
export function stemDurationLimit(rate = 96000, channels = 2) {
  return Math.floor((0xffffffff - 48) / (rate * channels * 4));
}
export const separationDevices = ['cpu', 'mps', 'cuda'] as const;
export type SeparationDevice = (typeof separationDevices)[number];
export interface SeparationPreferences {
  domain: (typeof separationDomains)[number];
  purpose?: (typeof separationPurposes)[number] | undefined;
  backend?: string | undefined;
  quality?: 'fast' | 'balanced' | 'high' | undefined;
  device?: SeparationDevice | 'auto' | undefined;
  performance?: 'speed' | 'memory' | 'quality' | 'balanced' | undefined;
  allowNonCommercial?: boolean | undefined;
  stems?: string[] | undefined;
}
export interface SeparationProfile {
  id: string;
  domains: readonly SeparationPreferences['domain'][];
  purpose: (typeof separationPurposes)[number];
  roles: readonly string[];
  devices: readonly SeparationDevice[];
  commercial: 'compatible' | 'non-commercial' | 'unverified';
  license: string | null;
  quality: number;
  cost: number;
  minimumMiB: number;
  assessment: string;
  source: string;
  localExport?: { pin: string; format: string };
}
export interface PinnedSeparator extends SeparationProfile {
  modelId: string;
  sha256: string;
  version: string;
}
export function validateRoles(roles: readonly string[]) {
  if (
    !roles.length ||
    new Set(roles).size !== roles.length ||
    roles.some(
      (role) =>
        typeof role !== 'string' || !/^[a-z][a-z0-9_-]{0,62}$/.test(role),
    )
  )
    throw new Error('INVALID_REQUEST: Expected distinct safe stem names.');
}
export const legacyRoles = ['voice', 'accompaniment'] as const;
const musicRoles = [
  'vocals',
  'drums',
  'bass',
  'piano',
  'acoustic-guitar',
  'electric-guitar',
  'winds',
  'strings',
  'keys',
  'pitched-percussion',
  'sitar',
  'effects',
];
const deformer = {
  domains: ['music', 'singing'],
  purpose: 'instruments',
  roles: musicRoles,
  devices: ['mps', 'cuda', 'cpu'],
  commercial: 'non-commercial',
  license: 'Treat as non-commercial pending checkpoint license verification',
  source: 'https://github.com/facebookresearch/DeFormer',
} as const;
const profiles: readonly SeparationProfile[] = [
  {
    id: 'bandit-v2',
    domains: ['speech', 'film', 'conversation'],
    purpose: 'dialogue',
    roles: legacyRoles,
    devices: ['cpu'],
    commercial: 'compatible',
    license: 'CC-BY-SA-4.0',
    quality: 2,
    cost: 2,
    minimumMiB: 256,
    assessment:
      'CPU dialogue estimate with residual background. Attribution and share-alike apply. Does not resolve speakers.',
    source: 'https://zenodo.org/records/12701995',
  },
  {
    id: 'htdemucs',
    domains: ['singing', 'music'],
    purpose: 'vocals',
    roles: legacyRoles,
    devices: ['cpu'],
    commercial: 'unverified',
    license: null,
    quality: 2,
    cost: 2,
    minimumMiB: 256,
    assessment:
      'CPU singing and residual instrumental. Native four-source training has limited instrument granularity. Verify weight terms separately from MIT code.',
    source: 'https://github.com/facebookresearch/demucs',
  },
  {
    ...deformer,
    id: 'deformer-s',
    localExport: {
      pin: 'OPENCUT_DEFORMER_S_SHA256',
      format:
        'scripts/export-separator.py, TorchScript 2.8 stereo, 44100 Hz, [1,2,time] to a dictionary keyed by role with [1,2,time] waveforms',
    },
    quality: 2,
    cost: 2,
    minimumMiB: 0,
    assessment:
      'Candidate for broad music coverage with lower expected memory and latency than M. Validate rare instruments, label mapping and CPU throughput.',
  },
  {
    ...deformer,
    id: 'deformer-m',
    localExport: {
      pin: 'OPENCUT_DEFORMER_M_SHA256',
      format:
        'scripts/export-separator.py, TorchScript 2.8 stereo, 44100 Hz, [1,2,time] to a dictionary keyed by role with [1,2,time] waveforms',
    },
    quality: 3,
    cost: 3,
    minimumMiB: 0,
    assessment:
      'Candidate for higher fidelity dense music at greater expected GPU memory cost. Verify stem coverage, accelerator support and quality against S.',
  },
  {
    id: 'sepformer-wsj02mix',
    localExport: {
      pin: 'OPENCUT_SEPFORMER_WSJ02MIX_SHA256',
      format:
        'scripts/export-separator.py, TorchScript 2.8 SpeechBrain, 8000 Hz, [1,time] to [1,time,2]',
    },
    domains: ['conversation', 'speech'],
    purpose: 'speakers',
    roles: ['speaker-1', 'speaker-2'],
    devices: ['mps', 'cpu', 'cuda'],
    commercial: 'compatible',
    license: 'Apache-2.0',
    quality: 2,
    cost: 3,
    minimumMiB: 0,
    assessment:
      'Dedicated two-speaker overlap model. Narrowband training limits fidelity. Prefer GPU for long inputs and match speaker permutations across windows.',
    source: 'https://huggingface.co/speechbrain/sepformer-wsj02mix',
  },
  {
    id: 'deepfilternet',
    domains: ['speech'],
    purpose: 'dialogue',
    roles: ['voice'],
    devices: ['cpu'],
    commercial: 'unverified',
    license: null,
    quality: 1,
    cost: 1,
    minimumMiB: 0,
    assessment:
      'Low-cost 48 kHz mono noise suppression only. Keep in denoise pipeline. Check embedded or local weight terms.',
    source: 'https://github.com/Rikorose/DeepFilterNet',
  },
];
export function localSeparatorAdapters(env: NodeJS.ProcessEnv) {
  const custom: SeparationProfile[] = [];
  if (env.OPENCUT_WAVEFORM_MODEL && env.OPENCUT_WAVEFORM_SHA256) {
    try {
      const value = JSON.parse(env.OPENCUT_WAVEFORM_MODEL);
      if (
        !value ||
        typeof value.id !== 'string' ||
        !/^local-[a-z][a-z0-9_-]{0,56}$/.test(value.id) ||
        !Array.isArray(value.roles) ||
        !separationPurposes.includes(value.purpose) ||
        !separationDomains.includes(value.domain) ||
        Object.keys(value).some(
          (k) => !['id', 'domain', 'purpose', 'roles'].includes(k),
        )
      )
        throw new Error('Invalid separator descriptor');
      validateRoles(value.roles);
      custom.push({
        id: value.id,
        domains: [value.domain],
        purpose: value.purpose,
        roles: value.roles,
        devices: ['cpu'],
        commercial: 'unverified',
        license: null,
        source: 'Explicit local model',
        quality: 1,
        cost: 3,
        minimumMiB: 256,
        assessment:
          'Explicit selection only. Verify model suitability and license.',
        localExport: {
          pin: 'OPENCUT_WAVEFORM_SHA256',
          format:
            'TorchScript 2.8 stereo 44100 Hz, six seconds, named waveform dictionary',
        },
      });
    } catch {
      custom.length = 0;
    }
  }
  return [...profiles, ...custom].flatMap((profile) => {
    if (!profile.localExport) return [];
    const sha256 = env[profile.localExport.pin];
    if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)) return [];
    const raw =
      (profile.id === 'deformer-s' &&
        sha256 ===
          'b29e871046261030f0d8a589d7d5f6db57b5779897cd9c0c4ede0c9f18dd2718') ||
      (profile.id === 'deformer-m' &&
        sha256 ===
          '71e7349625f591af13ecfb2a6dee3411f80609be7066bb278826ef0952d6f7ae');
    const model: PinnedSeparator = {
      ...profile,
      sha256,
      modelId: profile.id + (raw ? '-deformer-v1' : '-torchscript'),
      devices: raw ? ['cpu'] : profile.devices,
      version: '2.8.0',
      minimumMiB: raw ? (profile.id === 'deformer-m' ? 11264 : 6144) : 256,
    };
    return [
      {
        model,
        probe: (signal: AbortSignal) => probeSeparator(model, signal),
        open: openStemWorker,
      },
    ];
  });
}
export const separatorAdapters: readonly (SeparatorAdapter & {
  probe: (signal: AbortSignal) => ReturnType<typeof probeSeparator>;
})[] = localSeparatorAdapters(process.env);
export const separationCatalog = [
  ...separatorAdapters.map((adapter) => adapter.model),
  ...profiles.filter(
    (profile) =>
      !separatorAdapters.some((adapter) => adapter.model.id === profile.id),
  ),
];
export const pinnedSeparators: readonly PinnedSeparator[] = [
  ...separatorAdapters.map((adapter) => adapter.model),
  ...Object.entries(stemModels).map(([id, model]) => ({
    ...separationCatalog.find((item) => item.id === id)!,
    ...model,
  })),
];
export function separationPurpose(request: SeparationPreferences) {
  return (
    request.purpose ??
    (
      {
        speech: 'dialogue',
        film: 'dialogue',
        singing: 'vocals',
        music: 'instruments',
        conversation: 'speakers',
      } as const
    )[request.domain]
  );
}
export function selectSeparator(
  request: SeparationPreferences,
  available: readonly PinnedSeparator[],
  hardware: { devices: readonly SeparationDevice[]; memoryBytes: number },
) {
  const purpose = separationPurpose(request);
  if (request.stems) validateRoles(request.stems);
  const explicit = request.backend && request.backend !== 'auto';
  const compatible = available.filter(
    (model) =>
      (explicit
        ? model.id === request.backend
        : !model.id.startsWith('local-')) &&
      model.domains.includes(request.domain) &&
      model.purpose === purpose &&
      request.stems?.every((name) => model.roles.includes(name)) !== false,
  );
  if (!compatible.length)
    throw new Error(
      'UNAVAILABLE: No verified separator matches the source, purpose and requested stems.',
    );
  const licensed = compatible.filter(
    (model) =>
      model.commercial !== 'non-commercial' || request.allowNonCommercial,
  );
  if (!licensed.length)
    throw new Error(
      'UNSUPPORTED: Non-commercial model requires explicit allowNonCommercial.',
    );
  const candidates = licensed.flatMap((model) => {
    const device = (
      request.device && request.device !== 'auto'
        ? [request.device]
        : (['mps', 'cuda', 'cpu'] as const)
    ).find((d) => hardware.devices.includes(d) && model.devices.includes(d));
    const minimumMiB = model.minimumMiB || null;
    if (
      !device ||
      (minimumMiB !== null && minimumMiB * 1048576 > hardware.memoryBytes)
    )
      return [];
    const preference = request.performance;
    const quality = request.quality ?? 'balanced';
    const score =
      preference === 'memory'
        ? -(minimumMiB ?? Number.MAX_VALUE)
        : preference === 'speed' || quality === 'fast'
          ? -model.cost
          : preference === 'quality' || quality === 'high'
            ? model.quality
            : model.quality - model.cost / 2;
    return [{ model, device, score, quality }];
  });
  const rank = { compatible: 0, unverified: 1, 'non-commercial': 2 };
  candidates.sort(
    (a, b) =>
      rank[a.model.commercial] - rank[b.model.commercial] ||
      b.score - a.score ||
      Number(a.device === 'cpu') - Number(b.device === 'cpu') ||
      a.model.id.localeCompare(b.model.id),
  );
  if (!candidates.length)
    throw new Error(
      'UNAVAILABLE: No compatible device or sufficient model memory.',
    );
  return candidates[0]!;
}
