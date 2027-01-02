import * as media from '@opencut/media';
import * as videoFiles from './video-files.js';
import { runAudioOperation } from './audio-operation.js';

import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waveLayout, type StemManifest } from '@opencut/media';
import { it, expect, vi } from 'vitest';
import {
  audioStageSchema,
  roomRenderRequestSchema,
} from './audio-processing.js';
import {
  resolveStemMix,
  selectStemMix,
  sharesAudibleStem,
} from './stem-mix.js';

const settings = {
  manifest: 'derived/manifest.json',
  manifestId: 'a'.repeat(64),
};
function asset(roles = ['drums', 'keys', 'bass']) {
  return {
    manifestId: settings.manifestId,
    channels: 2,
    sampleRateHz: 48000,
    sampleCount: 8,
    sourceSha256: 'b'.repeat(64),
    stems: roles.map((role, index) => ({
      role,
      id: role + '-1',
      path: role + '.wav',
      sha256: String(index).repeat(64),
      rmsDbfs: index === 0 ? -40 : -12,
    })),
  } as StemManifest;
}
it('keeps provider edits reversible and renders selected IDs independently of mix solo', async () => {
  const original = asset();
  const before = structuredClone(original);
  const options = {
    ...settings,
    controls: [
      {
        id: 'drums-1',
        solo: true,
        gainDb: -2,
        pan: 0.5,
        automation: [{ sample: 50, db: -8 }],
      },
      { id: 'keys-1', mute: true },
      { id: 'bass-1', removed: true },
    ],
  };
  const route = await resolveStemMix(original, options, 'fixture.ts', vi.fn());
  expect(route.inputs.map((input) => !!input.muted)).toEqual([
    false,
    true,
    true,
  ]);
  const selected = selectStemMix(route, ['keys-1', 'drums-1'], false);
  expect(selected.inputs.map((input) => input.muted)).toEqual([false, false]);
  expect(selected.inputs[0]).toMatchObject({
    gainDb: -2,
    pan: 0.5,
    automation: [{ sample: 50, db: -8 }],
  });
  const dry = selectStemMix(route, ['drums-1'], true);
  expect(dry.inputs).toHaveLength(1);
  expect(dry.inputs[0]).toMatchObject({ gainDb: 0, effects: [] });
  expect(dry.inputs[0]?.pan).toBeUndefined();
  expect(dry.inputs[0]?.automation).toBeUndefined();
  expect(() => selectStemMix(route, ['bass-1'], false)).toThrow('removed');
  expect(route.inputs[1]?.muted).toBe(true);
  expect(original).toEqual(before);
  const automatic = await resolveStemMix(
    original,
    { ...settings, autoMix: true },
    'fixture.ts',
    vi.fn(),
  );
  expect(automatic.inputs.map((item) => item.gainDb)).toEqual([6, -12, -12]);
});
it('preserves legacy mode and gains and rejects unknown controls', async () => {
  const legacy = asset(['voice', 'accompaniment']);
  const route = await resolveStemMix(
    legacy,
    { ...settings, mode: 'voice', voiceGainDb: -4, accompanimentGainDb: 2 },
    'fixture.ts',
    vi.fn(),
  );
  expect(route.mode).toBe('voice');
  expect(route.inputs.map((item) => item.gainDb)).toEqual([-4, 2]);
  await expect(
    resolveStemMix(
      legacy,
      { ...settings, controls: [{ id: 'missing' }] },
      'fixture.ts',
      vi.fn(),
    ),
  ).rejects.toThrow('Unknown stem');
});
it('validates remix selection, duplicate controls, pan and automation order', () => {
  const parse = (controls: unknown[]) =>
    audioStageSchema.safeParse({
      type: 'stems',
      scope: { kind: 'clip', id: 'clip' },
      id: 'stage',
      settings: { ...settings, controls },
    }).success;
  const control = { id: 'keys-1', pan: -1 };
  expect(parse([control])).toBe(true);
  expect(parse([control, control])).toBe(false);
  expect(parse([{ ...control, pan: 2 }])).toBe(false);
  expect(
    parse([
      {
        ...control,
        automation: [
          { sample: 3, db: 0 },
          { sample: 2, db: 0 },
        ],
      },
    ]),
  ).toBe(false);
  expect(
    roomRenderRequestSchema.safeParse({ version: 1, stemIds: ['a', 'a'] })
      .success,
  ).toBe(false);
});
it('pins replacement content and rejects wrong layouts and stale samples', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'stem-mix-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'new.wav');
  const register = vi.fn();
  const load = (sha256: string) =>
    resolveStemMix(
      asset(),
      {
        ...settings,
        controls: [{ id: 'keys-1', replacement: { path: 'new.wav', sha256 } }],
      },
      join(root, 'video.ts'),
      register,
    );
  const hash = (data: Buffer) =>
    createHash('sha256').update(data).digest('hex');
  const { file, samples } = waveLayout(8).allocate();
  samples.writeFloatLE(0.25);
  await writeFile(path, file);
  const digest = hash(file);
  const route = await load(digest);
  expect(register).toHaveBeenCalledWith(path);
  expect(route.inputs[1]).toMatchObject({ id: 'keys-1', path, sha256: digest });
  samples.writeFloatLE(0.5);
  await writeFile(path, file);
  await expect(load(digest)).rejects.toThrow('STALE_INPUT');
  for (const bad of [
    waveLayout(16, 1),
    waveLayout(8, 2, 44100),
    waveLayout(9),
  ]) {
    const data = bad.allocate().file;
    await writeFile(path, data);
    await expect(load(hash(data))).rejects.toThrow('STALE_INPUT');
  }
});

it('detects copied replacement WAVs across audible providers with different sources', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'copies-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const { file, samples } = waveLayout(8).allocate();
  samples.writeFloatLE(0.25);
  const sha256 = createHash('sha256').update(file).digest('hex');
  async function provider(path: string, role: string, sourceSha256: string) {
    await writeFile(join(root, path), file);
    return resolveStemMix(
      { ...asset([role]), sourceSha256 },
      {
        ...settings,
        controls: [{ id: role + '-1', replacement: { path, sha256 } }],
      },
      join(root, 'video.ts'),
      vi.fn(),
    );
  }
  const left = await provider('one.wav', 'keys', 'b'.repeat(64));
  const right = await provider('two.wav', 'bass', 'c'.repeat(64));
  expect(sharesAudibleStem(left, right)).toBe(true);
  right.inputs[0]!.muted = true;
  expect(sharesAudibleStem(left, right)).toBe(false);
});

it('publishes new stereo remix, isolated and full tracks with revision and overwrite protection', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'remix-'));
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  const definition = join(root, 'fixture.sequence.ts');
  const source = join(root, 'original.wav');
  const route = await resolveStemMix(
    asset(),
    { ...settings, manifest: 'manifest.json' },
    definition,
    vi.fn(),
  );
  const identities = new Map<string, string>();
  for (const path of [
    definition,
    source,
    route.manifest,
    ...route.inputs.map((input) => input.path),
  ]) {
    await writeFile(path, 'synthetic ' + path);
    const fingerprint = await media.fingerprintSourceFile(path);
    identities.set(path, fingerprint.identity);
    const stem = route.inputs.find((input) => input.path === path);
    if (stem) stem.sha256 = fingerprint.sha256;
  }
  const clip = {
    clipId: 'clip',
    path: source,
    stemRoute: route,
    volume: 1,
    muted: false,
    required: true,
    frameCount: 1,
    timelineStartFrame: 0,
    sourceStartFrame: 0,
  };
  const scope = { kind: 'clip', id: 'clip' };
  const stages = [{ id: 'provider', type: 'stems', scope, settings }];
  const plan = {
    audioClips: [clip],
    sourceMetadata: new Map([[source, { audio: { channels: 2 } }]]),
    frameRate: { numerator: 30, denominator: 1 },
  };
  vi.spyOn(videoFiles, 'compileCachedVideo').mockResolvedValue({
    definition: {
      audioProcessing: {
        version: 1,
        stages,
      },
    },
    get frameCount() {
      return plan.audioClips.length;
    },
    sourceIdentity: (path: string) => identities.get(path),
    resolveRender: async () => plan,
  } as unknown as Awaited<ReturnType<typeof videoFiles.compileCachedVideo>>);
  vi.spyOn(media, 'discoverAudioBackends').mockResolvedValue([]);
  const render = vi
    .spyOn(media, 'renderRoomScope')
    .mockImplementation(async (_options, _read, _total, from, to) =>
      new Float32Array((to - from) * 2).fill(0.25),
    );
  const run = (file: string, request: Record<string, unknown>) =>
    runAudioOperation('render', {
      definition,
      output: join(root, file),
      request: { version: 1, scope, ...request },
    });
  const request = { stemIds: ['drums-1', 'bass-1'] };
  const result = await run('mix.wav', request);
  expect(result.diagnostics).toEqual([]);
  expect(result.outputs).toMatchObject([
    {
      sampleCount: 1600,
      stemIds: request.stemIds,
      channels: 2,
      appliedStageIds: ['provider'],
    },
  ]);
  const renderedIds = () =>
    render.mock.calls
      .at(-1)?.[0]
      .audioClips?.[0]?.stemRoute?.inputs.map((input) => input.id);
  expect(renderedIds()).toEqual(request.stemIds);
  const data = await readFile(join(root, 'mix.wav'));
  expect(data.length).toBe(56 + 1600 * 8);
  expect(data.readFloatLE(56)).toBe(0.25);
  expect((await run('mix.wav', request)).diagnostics[0]?.code).toBe(
    'COLLISION',
  );
  expect(
    (await run('stale.wav', { expectedRevisionId: '0'.repeat(64) }))
      .diagnostics[0]?.code,
  ).toBe('STALE_INPUT');
  expect(
    (await run('unknown.wav', { stemIds: ['missing'] })).diagnostics[0]?.code,
  ).toBe('INVALID_REQUEST');
  expect(render).toHaveBeenCalledTimes(1);
  expect(
    (await run('solo.wav', { scope: { kind: 'stem', id: 'keys-1' } }))
      .diagnostics,
  ).toEqual([]);
  expect(renderedIds()).toEqual(['keys-1']);
  expect(
    (await run('full.wav', { scope: { kind: 'mix' } })).diagnostics,
  ).toEqual([]);
  expect(renderedIds()).toEqual(['drums-1', 'keys-1', 'bass-1']);
  expect(
    (await run('original-copy.wav', { bypassStageIds: ['provider'] }))
      .diagnostics,
  ).toEqual([]);
  expect(renderedIds()).toBeUndefined();
  expect(clip.stemRoute.inputs).toHaveLength(3);

  const repeat = structuredClone(clip);
  repeat.clipId = 'repeat';
  repeat.timelineStartFrame = 1;
  repeat.stemRoute.inputs[1]!.removed = true;
  repeat.stemRoute.inputs[1]!.muted = true;
  plan.audioClips.push(repeat);
  const repeatScope = { kind: 'clip', id: repeat.clipId };
  stages.push({ id: 'second', type: 'stems', scope: repeatScope, settings });
  const solo = { scope: { kind: 'stem', id: 'keys-1' } };
  expect((await run('repeat.wav', solo)).diagnostics).toEqual([]);
  expect(
    render.mock.calls.at(-1)?.[0].audioClips?.map((item) => item.clipId),
  ).toEqual(['clip']);
  expect(
    (await run('removed.wav', { scope: repeatScope, stemIds: ['keys-1'] }))
      .diagnostics[0]?.code,
  ).toBe('INVALID_REQUEST');
  clip.stemRoute.inputs[1]!.removed = true;
  clip.stemRoute.inputs[1]!.muted = true;
  expect((await run('none.wav', solo)).diagnostics[0]?.code).toBe(
    'INVALID_REQUEST',
  );
});
