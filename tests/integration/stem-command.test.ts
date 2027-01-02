import { it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as media from '../../packages/media/src/index.js';
import * as files from '../../packages/core/src/video-files.js';
import { separateAudio, reviseAudio, renderAudio } from '@opencut/sdk';
import {
  parseCommandLine,
  resolveCommand,
} from '../../apps/cli/src/commands.js';
import { runAudioCommand } from '../../apps/cli/src/audio-command.js';
import { runSeparatorCommand } from '../../apps/cli/src/separator-command.js';

afterEach(() => vi.restoreAllMocks());
function parse(...args: string[]) {
  const { positionals, values } = parseCommandLine(args);
  return { ...resolveCommand(positionals, values), values };
}
it('accepts local checkpoint flags only for install and reports the verified model', async () => {
  const { command, file, values } = parse(
    'models',
    'install',
    'htdemucs',
    '--checkpoint',
    'local.th',
    '--allow-non-commercial',
    '--json',
  );
  const result = { model: { id: file }, status: 'verified' };
  const install = vi.fn().mockResolvedValue(result);
  vi.spyOn(media, 'separatorStore').mockReturnValue({
    install,
  } as unknown as ReturnType<typeof media.separatorStore>);
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  await runSeparatorCommand(command, file, values);
  expect(install).toHaveBeenCalledWith(resolve('local.th'), {
    signal: expect.any(AbortSignal),
    allowNonCommercial: true,
  });
  expect(output).toHaveBeenCalledWith(JSON.stringify(result));
  expect(() => parse('models', 'remove', file, '--checkpoint', 'x')).toThrow(
    'does not apply',
  );
  expect(() =>
    parse('audio', 'render', 'project.sequence.ts', '--progress'),
  ).toThrow('does not apply');
  await expect(runSeparatorCommand(command, file, {})).rejects.toThrow(
    '--checkpoint',
  );
  expect(install).toHaveBeenCalledTimes(1);
});
it('inspects a named separator while preserving the legacy argument-free command', async () => {
  const inspect = vi.fn().mockResolvedValue({ status: 'verified' });
  const store = vi
    .spyOn(media, 'separatorStore')
    .mockReturnValue({ inspect } as unknown as ReturnType<
      typeof media.separatorStore
    >);
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(parse('models', 'inspect', '--json').file).toBe('');
  const args = parse('models', 'inspect', 'sepformer-wsj02mix', '--json');
  expect(args.file).toBe('sepformer-wsj02mix');
  await runSeparatorCommand(args.command, args.file, args.values);
  expect(store).toHaveBeenCalledWith('sepformer-wsj02mix');
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(JSON.parse(stdout.mock.calls[0]![0])).toEqual({ status: 'verified' });
  expect(() => parse('models', 'inspect', 'a', 'b')).toThrow('Usage');
  expect(() => parse('models', 'inspect', '  ')).toThrow('Usage');
  expect(() => parse('models', 'list', 'a')).toThrow('Usage');
  expect(() => parse('models', 'remove')).toThrow('Usage');
});
it('lists checkpoint status and licenses and removes only the selected model', async () => {
  const remove = vi.fn().mockResolvedValue(undefined);
  const store = vi.spyOn(media, 'separatorStore').mockImplementation(
    (id) =>
      ({
        inspect: async () => ({ status: 'missing', model: { id } }),
        remove,
      }) as unknown as ReturnType<typeof media.separatorStore>,
  );
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  const list = parse('models', 'list', '--json');
  await runSeparatorCommand(list.command, list.file, list.values);
  expect(JSON.parse(stdout.mock.calls[0]![0])).toContainEqual(
    expect.objectContaining({
      model: expect.objectContaining({
        id: 'htdemucs',
        commercial: expect.any(String),
      }),
      status: 'missing',
    }),
  );
  expect(remove).not.toHaveBeenCalled();
  const command = parse('models', 'remove', 'htdemucs', '--json');
  await runSeparatorCommand(command.command, command.file, command.values);
  expect(store).toHaveBeenLastCalledWith('htdemucs');
  expect(remove).toHaveBeenCalledTimes(1);
  expect(JSON.parse(stdout.mock.calls[1]![0])).toMatchObject({
    status: 'missing',
  });
});
it('streams progress separately from the response and respects cancellation and authorization', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'audio-command-'));
  const exitCode = process.exitCode;
  onTestFinished(async () => {
    process.exitCode = exitCode;
    await rm(root, { recursive: true, force: true });
  });
  const definition = join(root, 'example.sequence.ts'),
    path = join(root, 'audio.wav'),
    output = join(root, 'derived');
  await writeFile(definition, 'synthetic');
  await writeFile(path, 'synthetic');
  vi.spyOn(files, 'compileCachedVideo').mockResolvedValue({
    definition: {},
    sourceIdentity: () => undefined,
    resolveRender: async () => ({
      audioClips: [{ path, clipId: 'song' }],
      sourceMetadata: new Map(),
    }),
  } as unknown as Awaited<ReturnType<typeof files.compileCachedVideo>>);
  vi.spyOn(media, 'probeMedia').mockResolvedValue({
    audio: { channels: 2, index: 0, sampleRate: 48000, durationSeconds: 1 },
  } as media.MediaMetadata);
  const worker = vi
    .spyOn(media, 'separateStems')
    .mockImplementation(async (job) => {
      job.onProgress?.(0.5);
      job.signal.throwIfAborted();
      await job.verifyInputs();
      job.onProgress?.(1);
      return {
        manifest: {
          manifestId: 'a'.repeat(64),
          stems: [{ state: 'present', path: 'voice.wav' }],
        } as media.StemManifest,
        bytes: 100,
      };
    });
  const request = {
    version: 1,
    scope: { kind: 'clip', id: 'song' },
    backend: 'bandit-v2',
    domain: 'speech',
    authorizeDerived: true,
    quality: 'fast',
    performance: 'memory',
    device: 'cpu',
  } as const;
  const { values, file } = parse(
    'audio',
    'separate',
    definition,
    '--request',
    JSON.stringify(request),
    '--output',
    output,
    '--progress',
  );
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  await runAudioCommand('separate', file, values);
  expect(stdout).toHaveBeenCalledTimes(1);
  expect(JSON.parse(stdout.mock.calls[0]![0])).toMatchObject({
    status: 'complete',
    outputs: [
      { path: join(output, 'manifest.json') },
      { path: join(output, 'voice.wav') },
    ],
  });
  expect(stderr.mock.calls.map(([s]) => JSON.parse(s).fraction)).toEqual([
    0.5, 1,
  ]);
  expect(worker.mock.calls[0]![0]).toMatchObject({
    quality: 'fast',
    performance: 'memory',
    device: 'cpu',
    backend: 'bandit-v2',
  });
  const controller = new AbortController();
  expect(
    await separateAudio({
      definition,
      request,
      output,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    }),
  ).toMatchObject({
    status: 'incomplete',
    diagnostics: [{ code: 'CANCELLED' }],
  });
  await runAudioCommand('separate', file, {
    ...values,
    request: JSON.stringify({ ...request, authorizeDerived: false }),
  });
  expect(JSON.parse(stdout.mock.calls[1]![0])).toMatchObject({
    status: 'error',
    diagnostics: [{ code: 'INVALID_REQUEST' }],
  });
  expect(worker).toHaveBeenCalledTimes(2);
  const expectedRevisionId = '0'.repeat(64);
  const settings = join(root, 'settings.json');
  const audioMixEdit = {
    stems: { provider: { manifestId: 'a'.repeat(64), stemIds: ['keys'] } },
  };
  await writeFile(settings, JSON.stringify(audioMixEdit));
  const render = parse(
    'audio',
    'render',
    file,
    '--mix-settings',
    settings,
    '--output',
    join(root, 'track.wav'),
    '--request',
    JSON.stringify({ version: 1, expectedRevisionId }),
  );
  await runAudioCommand('render', render.file, render.values);
  expect(files.compileCachedVideo).toHaveBeenLastCalledWith(
    definition,
    expect.objectContaining({ audioMixEdit }),
  );
  expect(JSON.parse(stdout.mock.calls[2]![0])).toMatchObject({
    diagnostics: [{ code: 'STALE_INPUT' }],
  });
  expect(
    await reviseAudio({
      definition,
      request: { version: 1, expectedRevisionId, stages: [], dryRun: true },
    }),
  ).toMatchObject({ diagnostics: [{ code: 'STALE_INPUT' }] });
  expect(
    await renderAudio({
      definition,
      output: join(root, 'mix.wav'),
      request: {
        version: 1,
        expectedRevisionId,
        scope: request.scope,
        stemIds: ['keys'],
      },
    }),
  ).toMatchObject({ diagnostics: [{ code: 'STALE_INPUT' }] });
});
