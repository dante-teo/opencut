import { createHash } from 'node:crypto';
import { renderAudio } from '@opencut/sdk';
import * as mediaProcess from '../../packages/media/src/process.js';
import * as files from '../../packages/core/src/video-files.js';
import { it, expect, vi } from 'vitest';
import { mkdtemp, writeFile, copyFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { parseVideoDefinition } from '../../packages/core/src/video-definition.js';
import { compileRevisionDefinition } from '../../packages/core/src/video-revision-output.js';
import { readMixControls } from '../../apps/cli/src/mix-options.js';

vi.mock('@opencut/media', async (original) => ({
  ...(await original<typeof import('../../packages/media/src/index.js')>()),
  renderRoomScope: async () => new Float32Array(96000).fill(0.25),
  renderProfessionalPremaster: async () => ({
    path: 'synthetic.wav',
    warnings: [],
  }),
  probeMedia: async (path: string) => ({
    path,
    formatName: 'wav',
    durationSeconds: 1,
    hasAudio: true,
    audio: {
      index: 0,
      codec: 'pcm_f32le',
      durationSeconds: 1,
      sampleRate: 48000,
      channels: 1,
    },
  }),
  verifyStemManifest: async (
    file: string,
    manifestId: string,
    sourceSha256: string,
    _signal: unknown,
    _registry: unknown,
    register: (file: string) => void,
  ) => {
    for (const role of ['keys', 'bass', 'voice'])
      register(join(dirname(file), role + '.wav'));
    return {
      manifestId,
      sourceSha256,
      streamIndex: 0,
      channels: 1,
      sampleRateHz: 48000,
      sampleCount: 48000,
      stems: ['keys', 'bass', 'voice'].map((role) => ({
        role,
        id: role,
        path: role + '.wav',
        sha256: createHash('sha256')
          .update(role + '.wav')
          .digest('hex'),
      })),
    };
  },
}));

async function fixture(root: string, extra: unknown[] = []) {
  for (const name of [
    'source.wav',
    'keys.wav',
    'bass.wav',
    'voice.wav',
    'manifest.json',
  ])
    await writeFile(join(root, name), name);
  const path = join(root, 'example.sequence.ts');
  const manifestId = 'a'.repeat(64);
  const definition = parseVideoDefinition({
    canvas: { width: 160, height: 90, frameRate: 30, durationFrames: 30 },
    assets: { song: { kind: 'audio', path: 'source.wav' } },
    tracks: [
      {
        id: 'track',
        type: 'audio',
        clips: [{ asset: 'song', id: 'songclip', at: 0, sourceOut: 30 }],
      },
    ],
    audioProcessing: {
      version: 1,
      stages: [
        {
          id: 'provider',
          type: 'stems',
          scope: { kind: 'clip', id: 'songclip' },
          settings: {
            manifest: 'manifest.json',
            manifestId,
            controls: [{ id: 'keys', gainDb: -7, mute: true }],
          },
        },
        ...extra,
      ],
    },
  });
  return { path, definition, manifestId };
}
it('uses the watched settings for preview and delivery and pins preview inputs', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'stem-preview-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));

  const { path, definition, manifestId } = await fixture(root);
  const file = join(root, 'mix.json');
  const provider = {
    manifestId,
    stemIds: ['keys'],
    controls: [{ id: 'keys', pan: 0.4 }],
  };
  await writeFile(file, JSON.stringify({ stems: { provider } }));
  const { audioMixEdit } = await readMixControls(
    { 'mix-settings': file },
    new AbortController().signal,
  );
  async function route(preview: boolean, edit = audioMixEdit) {
    const video = await compileRevisionDefinition(path, definition, {
      preview,
      delivery: !preview,
      audioMixEdit: edit,
      ...(preview && {
        inputs: {
          record: vi.fn(),
          async snapshotMedia(input: string) {
            const copy = join(root, 'copy-' + basename(input));
            await copyFile(input, copy);
            return copy;
          },
        },
      }),
    });
    return (await video.resolveRender()).audioClips[0]!.stemRoute!;
  }
  const live = await route(true);
  const delivery = await route(false);
  expect(delivery.inputs).toMatchObject([
    { id: 'keys', gainDb: -7, pan: 0.4, muted: false },
  ]);
  expect(live.inputs).toEqual(
    delivery.inputs.map((input) => ({
      ...input,
      path: join(root, 'copy-keys.wav'),
    })),
  );
  const dry = await route(false, {
    stems: { provider: { ...provider, audition: 'dry' } },
  });
  expect(dry.inputs[0]?.gainDb).toBe(0);
  expect(dry.inputs[0]?.pan).toBeUndefined();
  await expect(
    route(true, {
      stems: { provider: { ...provider, manifestId: 'c'.repeat(64) } },
    }),
  ).rejects.toThrow('STALE_INPUT');
  await expect(
    route(false, {
      stems: { provider: { ...provider, stemIds: ['missing'] } },
    }),
  ).rejects.toThrow('Unknown');
  expect((await route(false, { mix: null })).inputs[0]?.muted).toBe(true);
  await writeFile(join(root, 'keys.wav'), 'changed');
  expect(await readFile(live.inputs[0]!.path, 'utf8')).toBe('keys.wav');
});

it('validates both authored vocal routes before auditioning just the voice', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'vocal-audition-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));

  const { path, definition, manifestId } = await fixture(root, [
    {
      id: 'vocals',
      type: 'vocal-mix',
      scope: { kind: 'mix' },
      settings: {
        routes: [
          { id: 'lead', input: { kind: 'stem', id: 'voice' }, role: 'vocal' },
          {
            id: 'bed',
            input: { kind: 'stem', id: 'bass' },
            role: 'accompaniment',
          },
        ],
      },
    },
  ]);
  for (const preview of [true, false]) {
    const video = await compileRevisionDefinition(path, definition, {
      preview,
      delivery: !preview,
      audioMixEdit: { stems: { provider: { manifestId, stemIds: ['voice'] } } },
    });
    const clip = (await video.resolveRender()).audioClips[0]!;
    expect(clip.stemRoute?.inputs.map((input) => input.id)).toEqual(['voice']);
    expect(clip.vocalMix?.routes.map((route) => route.id)).toEqual([
      'lead',
      'bed',
    ]);
  }
});

it.for(['dry', 'professional', 'isolated'])(
  'exports %s WAV with the effective processing graph',
  async (mode, { onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'stem-wav-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));

    const { path, definition, manifestId } = await fixture(
      root,
      mode === 'dry'
        ? [
            {
              type: 'denoise',
              id: 'clean',
              scope: { kind: 'stem', id: 'voice' },
              settings: { backend: 'deepfilternet' },
            },
          ]
        : [],
    );
    await writeFile(path, 'synthetic');
    const compile = vi
      .spyOn(files, 'compileCachedVideo')
      .mockImplementation(async (file, options) =>
        compileRevisionDefinition(file, definition, {
          audioMixEdit: options?.audioMixEdit,
        }),
      );
    onTestFinished(() => compile.mockRestore());
    vi.stubEnv('OPENCUT_DEEPFILTER', undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const tool = vi
      .spyOn(mediaProcess, 'runMediaTool')
      .mockImplementation(async (_, args, _buffer, _timeout, control) => {
        if (control?.onDiagnostics) {
          control.onDiagnostics(
            '{"input_i":"-20","input_tp":"-8","input_lra":"2"}',
          );
        } else {
          const samples = new Float32Array(96000).fill(0.5);
          await writeFile(args.at(-1)!, new Uint8Array(samples.buffer), {
            flag: 'wx',
          });
        }
        return Buffer.alloc(0);
      });
    onTestFinished(() => tool.mockRestore());
    const output = join(root, 'output.wav');
    const result = await renderAudio({
      definition: path,
      output,
      audioMixEdit:
        mode === 'dry'
          ? {
              stems: {
                provider: { manifestId, stemIds: ['voice'], audition: 'dry' },
              },
            }
          : { mix: { preset: 'clear-voiceover' } },
      request: {
        version: 1,
        ...(mode === 'isolated' && { scope: { kind: 'stem', id: 'voice' } }),
      },
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.status).toBe('complete');
    if (mode === 'dry') expect(result.bypassedStageIds).toContain('clean');
    if (mode === 'professional') {
      expect(tool.mock.calls[1]?.[1]).toContain('volume=4dB:precision=double');
      expect(tool.mock.calls[2]?.[1]).toContain('apad,atrim=end_sample=48000');
    } else expect(tool).not.toHaveBeenCalled();
    const wav = await readFile(output);
    expect(wav.readFloatLE(wav.length - 4)).toBe(
      mode === 'professional' ? 0.5 : 0.25,
    );
  },
);
