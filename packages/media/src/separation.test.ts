import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect, vi, afterEach, beforeAll } from 'vitest';
import {
  localSeparatorAdapters,
  selectSeparator,
  pinnedSeparators,
  validateRoles,
  type PinnedSeparator,
} from './separation.js';
import { separatorStore } from './separator-store.js';
import {
  separateStems,
  verifyStemManifest,
  possibleStemIds,
  type StemJob,
} from './stem-assets.js';
import * as processTools from './process.js';
import { discoverAudioBackends } from './audio-discovery.js';

let home: string;
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'separation-'));
  await writeFile(join(home, 'backend'), 'test executable', { mode: 0o700 });
  return () => rm(home, { recursive: true, force: true });
});
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => home,
}));

vi.mock('./stem-io.js', async (original) => ({
  ...(await original<typeof import('./stem-io.js')>()),
  decodeStem: async function* () {
    yield Buffer.alloc(32);
  },
  openStemWorker: () => ({
    infer: async (input: Buffer) => [Buffer.from(input)],
    finish: async () => {},
    dispose: async () => {},
  }),
}));
const payload = Buffer.from('synthetic checkpoint');
const model: PinnedSeparator = {
  ...pinnedSeparators.find((item) => item.id === 'htdemucs')!,
  id: 'htdemucs',
  sha256: createHash('sha256').update(payload).digest('hex'),
  commercial: 'compatible',
  roles: ['drums', 'keys', 'other'],
  purpose: 'instruments',
};
const hardware = { devices: ['mps', 'cpu'] as const, memoryBytes: 2 ** 30 };
afterEach(() => vi.unstubAllEnvs());
it('selects by purpose, device, resources, preference and license', () => {
  expect(
    selectSeparator({ domain: 'speech' }, pinnedSeparators, hardware).model.id,
  ).toBe('bandit-v2');
  expect(
    selectSeparator({ domain: 'singing' }, pinnedSeparators, hardware).model.id,
  ).toBe('htdemucs');
  expect(() =>
    selectSeparator({ domain: 'conversation' }, pinnedSeparators, hardware),
  ).toThrow('UNAVAILABLE');
  const fast: PinnedSeparator = {
    ...model,
    id: 'fast',
    quality: 1,
    cost: 1,
    minimumMiB: 64,
    devices: ['mps'],
  };
  const restricted: PinnedSeparator = {
    ...model,
    id: 'restricted',
    quality: 3,
    commercial: 'non-commercial',
  };
  const models = [restricted, fast, model];
  expect(
    selectSeparator(
      { domain: 'music', quality: 'high', allowNonCommercial: true },
      models,
      hardware,
    ).model,
  ).toBe(model);
  expect(
    selectSeparator({ domain: 'music', quality: 'fast' }, models, hardware)
      .device,
  ).toBe('mps');
  expect(
    selectSeparator({ domain: 'music', device: 'cpu' }, models, hardware).model,
  ).toBe(model);
  expect(
    selectSeparator(
      { domain: 'music', performance: 'memory' },
      models,
      hardware,
    ).model,
  ).toBe(fast);
  expect(
    selectSeparator({ domain: 'music' }, models, {
      ...hardware,
      memoryBytes: 100 * 1048576,
    }).model,
  ).toBe(fast);
  expect(() =>
    selectSeparator(
      { domain: 'music', backend: 'restricted' },
      models,
      hardware,
    ),
  ).toThrow('Non-commercial');
  expect(
    selectSeparator(
      { domain: 'music', backend: 'restricted', allowNonCommercial: true },
      models,
      hardware,
    ).model,
  ).toBe(restricted);
  expect(() =>
    selectSeparator({ domain: 'music', stems: ['unknown'] }, models, hardware),
  ).toThrow('UNAVAILABLE');
  for (const roles of [['a', 'a'], ['../x'], []])
    expect(() => validateRoles(roles)).toThrow();
});
it('prefers known fitting memory requirements over unknown ones', () => {
  const unknown = { ...model, id: 'unknown', minimumMiB: 0 };
  const known = { ...model, minimumMiB: 64 };
  const selection = selectSeparator(
    { domain: 'music', performance: 'memory' },
    [unknown, model, known],
    { ...hardware, memoryBytes: 64 * 1048576 },
  );
  expect(selection.model).toBe(known);
});
it.each([
  ['deep_filter 0.5.6', 'available'],
  ['deep-filter 0.5.6', 'available'],
  ['deep_filter 0.5.5', 'incompatible'],
  ['other 0.5.6', 'incompatible'],
])(
  'identifies the reported DeepFilterNet executable %s',
  async (version, state) => {
    vi.stubEnv('OPENCUT_DEEPFILTER', join(home, 'backend'));
    vi.stubEnv('OPENCUT_AUDIO_PYTHON', join(home, 'backend'));
    const probe = vi
      .spyOn(processTools, 'runMediaTool')
      .mockResolvedValue(Buffer.from(version));
    try {
      const [item] = await discoverAudioBackends(
        new AbortController().signal,
        true,
        false,
      );
      expect(item).toMatchObject({ id: 'deepfilternet', version, state });
    } finally {
      probe.mockRestore();
    }
  },
);
it('reports candidates without permitting automatic use', async () => {
  for (const name of [
    'PATH',
    'OPENCUT_AUDIO_PYTHON',
    'OPENCUT_DIALOGUE_PYTHON',
    'OPENCUT_DEEPFILTER_MODEL',
    'OPENCUT_DEEPFILTER',
    'TORCH_HOME',
  ])
    vi.stubEnv(name, '');
  const capabilities = await discoverAudioBackends(
    new AbortController().signal,
  );
  for (const id of ['deformer-s', 'deformer-m'])
    expect(capabilities.find((c) => c.id === id)).toMatchObject({
      state: 'unavailable',
      separation: { commercial: 'non-commercial' },
    });
  expect(capabilities.some((c) => c.id === 'deepfilternet')).toBe(true);
});
it('installs only verified offline weights without overwriting invalid files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weights-'));
  try {
    vi.stubEnv('TORCH_HOME', root);
    const source = join(root, 'input');
    const store = separatorStore(model.id, [model]);
    expect((await store.inspect()).status).toBe('missing');
    await writeFile(source, 'wrong');
    await expect(store.install(source)).rejects.toThrow('MODEL_INVALID');
    await writeFile(source, payload);
    const installed = await store.install(source);
    expect(installed.status).toBe('verified');
    expect((await store.install(source)).status).toBe('verified');
    await writeFile(installed.path, 'changed');
    expect((await store.inspect()).status).toBe('invalid');
    await expect(store.install(source)).rejects.toThrow('MODEL_INVALID');
    await store.remove();
    await store.remove();
    expect((await store.inspect()).status).toBe('missing');
    expect(await readFile(source)).toEqual(payload);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
function syntheticJob(root: string): StemJob {
  return {
    path: 'synthetic',
    index: 0,
    channels: 1,
    rate: 8000,
    duration: 0.001,
    backend: 'htdemucs',
    revisionId: 'a'.repeat(64),
    sourceSha256: 'b'.repeat(64),
    destination: join(root, 'legacy'),
    memory: 2 ** 30,
    maxTempBytes: 2 ** 20,
    signal: new AbortController().signal,
    verifyInputs: async () => {},
  };
}
it('rejects short jobs before inference and oversized backing buffers after inference', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'budget-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const pin = {
    ...model,
    id: 'test-model',
    roles: Array.from({ length: 12 }, (_, i) => 'stem' + i),
  };
  const job = { ...syntheticJob(root), backend: pin.id, memory: 2 ** 20 };
  const infer = vi.fn(async () => ({
    frames: 8,
    mix: Buffer.alloc(job.memory).subarray(0, 32),
    outputs: new Map(pin.roles.map((role) => [role, Buffer.alloc(32)])),
  }));
  const adapter = { model: pin, infer };
  await expect(
    separateStems({ ...job, duration: 1, rate: 96000, channels: 2 }, adapter),
  ).rejects.toThrow('BUDGET');
  await expect(
    separateStems(
      { ...job, duration: 1, rate: 96000, channels: 2, memory: 12 * 2 ** 20 },
      adapter,
    ),
  ).rejects.toThrow('BUDGET');
  expect(infer).not.toHaveBeenCalled();
  await expect(separateStems(job, adapter)).rejects.toThrow('BUDGET');
  expect(infer).toHaveBeenCalledOnce();
});
it('round trips film dialogue with Bandit', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'film-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const job = syntheticJob(root);
  const { manifest } = await separateStems({
    ...job,
    backend: 'bandit-v2',
    domain: 'film',
  });
  expect(manifest.domain).toBe('film');
  await expect(
    verifyStemManifest(
      join(job.destination, 'manifest.json'),
      manifest.manifestId,
      job.sourceSha256,
    ),
  ).resolves.toEqual(manifest);
});
it('publishes legacy and named aligned WAVs and rejects stale assets and untrusted models', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stems-'));
  try {
    const job = syntheticJob(root);
    const legacy = await separateStems(job);
    expect(legacy.manifest.version).toBe(1);
    expect(legacy.manifest.stems.map((s) => s.id)).toEqual(
      possibleStemIds(job.sourceSha256).slice(-2),
    );
    const pin = { ...model, id: 'test-model' };
    job.backend = pin.id;
    job.domain = 'music';
    job.destination = join(root, 'named');
    const outputs = new Map(pin.roles.map((role) => [role, Buffer.alloc(32)]));
    const mix = Buffer.alloc(32);
    mix.writeFloatLE(0.5);
    outputs.get('keys')!.writeFloatLE(0.5);
    const adapter = {
      model: pin,
      infer: async (input: Readonly<StemJob>) => {
        expect(input.domain).toBe('music');
        return { mix, outputs, frames: 8 };
      },
    };
    const { manifest } = await separateStems(job, adapter);
    expect(manifest.domain).toBe('music');
    expect(manifest.exactReconstruction).toBe(true);
    expect(manifest.stems.map((s) => s.role)).toEqual(pin.roles);
    const verify = (pins: PinnedSeparator[]) =>
      verifyStemManifest(
        join(job.destination, 'manifest.json'),
        manifest.manifestId,
        job.sourceSha256,
        job.signal,
        pins,
      );
    await expect(verify([{ ...pin, domains: ['singing'] }])).rejects.toThrow(
      'STALE_INPUT',
    );
    await expect(verify([])).rejects.toThrow('STALE_INPUT');
    await expect(verify([pin])).resolves.toEqual(manifest);
    const registered: string[] = [];
    await expect(
      verifyStemManifest(
        join(job.destination, 'manifest.json'),
        manifest.manifestId,
        job.sourceSha256,
        job.signal,
        [pin],
        (path) => registered.push(path),
      ),
    ).resolves.toEqual(manifest);
    expect(registered).toEqual(
      pin.roles.map((role) => join(job.destination, `${role}.wav`)),
    );
    await expect(
      verify([{ ...pin, roles: ['keys', 'drums', 'other'] }]),
    ).rejects.toThrow('STALE_INPUT');
    await expect(verify([{ ...pin, sha256: 'c'.repeat(64) }])).rejects.toThrow(
      'STALE_INPUT',
    );
    const { manifestId, ...body } = manifest;
    const forged = {
      ...body,
      stems: body.stems.map((stem) => ({ ...stem, path: '../outside.wav' })),
    };
    const digest = createHash('sha256')
      .update(JSON.stringify(forged))
      .digest('hex');
    const file = join(job.destination, 'manifest.json');
    await writeFile(file, JSON.stringify({ ...forged, manifestId: digest }));
    await expect(
      verifyStemManifest(file, digest, job.sourceSha256, job.signal, [pin]),
    ).rejects.toThrow('STALE_INPUT');
    await writeFile(file, JSON.stringify({ ...body, manifestId }));
    await writeFile(join(job.destination, 'keys.wav'), Buffer.alloc(88));
    await expect(verify([pin])).rejects.toThrow('STALE_INPUT');
    job.destination = join(root, 'invalid');
    await expect(
      separateStems({ ...job, domain: 'speech' }, adapter),
    ).rejects.toThrow('INVALID_REQUEST');
    outputs.set('keys', Buffer.alloc(4));
    await expect(separateStems(job, adapter)).rejects.toThrow('misaligned');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reuses only verified inference results across presentation changes', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'source-reuse-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const pin = { ...model, id: 'cache-test' };
  const job = {
    ...syntheticJob(root),
    backend: pin.id,
    domain: 'music' as const,
  };
  const infer = vi.fn(async () => ({
    frames: 8,
    mix: Buffer.alloc(32),
    outputs: new Map(pin.roles.map((role) => [role, Buffer.alloc(32)])),
  }));
  const adapter = { model: pin, infer };
  const first = await separateStems(job, adapter);
  const edited = {
    ...job,
    revisionId: 'd'.repeat(64),
    destination: join(root, 'edited'),
  };
  const { manifest } = await separateStems(edited, adapter);
  expect(infer).toHaveBeenCalledOnce();
  expect(manifest.revisionId).toBe(edited.revisionId);
  expect(manifest.manifestId).not.toBe(first.manifest.manifestId);
  await expect(
    verifyStemManifest(
      join(edited.destination, 'manifest.json'),
      manifest.manifestId,
      edited.sourceSha256,
      edited.signal,
      [pin],
    ),
  ).resolves.toEqual(manifest);
  await writeFile(join(edited.destination, 'keys.wav'), 'corrupted');
  await separateStems(
    { ...edited, destination: join(root, 'restored') },
    adapter,
  );
  expect(infer).toHaveBeenCalledTimes(2);
  await separateStems(
    {
      ...edited,
      destination: join(root, 'replaced'),
      sourceSha256: 'c'.repeat(64),
    },
    adapter,
  );
  expect(infer).toHaveBeenCalledTimes(3);
});

it('accepts pinned named layouts only through explicit local configuration', () => {
  const spec = {
    id: 'local-example',
    domain: 'music',
    purpose: 'instruments',
    roles: ['ember', 'rain', 'stream'],
  };
  const parse = (input: unknown, sha256 = model.sha256) =>
    localSeparatorAdapters({
      OPENCUT_WAVEFORM_MODEL: JSON.stringify(input),
      OPENCUT_WAVEFORM_SHA256: sha256,
    });
  expect(parse(spec, 'invalid')).toEqual([]);
  expect(parse({ ...spec, id: 'htdemucs' })).toEqual([]);
  expect(parse({ ...spec, roles: ['../bad'] })).toEqual([]);
  expect(parse({ ...spec, command: 'forbidden' })).toEqual([]);
  const pin = parse(spec)[0]!.model;
  expect(pin.roles).toEqual(spec.roles);
  expect(() => selectSeparator({ domain: 'music' }, [pin], hardware)).toThrow(
    'UNAVAILABLE',
  );
  expect(
    selectSeparator({ domain: 'music', backend: spec.id }, [pin], hardware)
      .model,
  ).toBe(pin);
});
