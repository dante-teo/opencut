import { AcceleratorError } from './stem-io.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { separateStems, type StemJob } from './stem-assets.js';
import { localSeparatorAdapters, selectSeparator } from './separation.js';
import { separatorPath } from './separator-store.js';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn,
}));
const [music, speech] = localSeparatorAdapters({
  OPENCUT_DEFORMER_S_SHA256: 'c'.repeat(64),
  OPENCUT_SEPFORMER_WSJ02MIX_SHA256: 'd'.repeat(64),
}) as [
  ReturnType<typeof localSeparatorAdapters>[number],
  ReturnType<typeof localSeparatorAdapters>[number],
];
afterEach(() => {
  vi.unstubAllEnvs();
  spawn.mockReset();
});

async function fixture(
  onFinished: (cleanup: () => Promise<void>) => void,
  source: Buffer,
  predict: (data: Buffer) => Buffer | undefined,
) {
  const root = await mkdtemp(join(tmpdir(), 'stem-stream-'));
  onFinished(() => rm(root, { recursive: true, force: true }));
  vi.stubEnv('OPENCUT_AUDIO_PYTHON', '/synthetic/python');
  const controller = new AbortController();
  const job: StemJob = {
    path: 'synthetic',
    index: 3,
    channels: 2,
    rate: 8000,
    duration: source.length / 64000,
    backend: speech.model.id,
    device: 'mps',
    revisionId: 'a'.repeat(64),
    sourceSha256: 'b'.repeat(64),
    destination: join(root, 'first'),
    memory: 2 ** 30,
    maxTempBytes: 2 ** 27,
    signal: controller.signal,
    verifyInputs: vi.fn(async () => {}),
  };
  const kill = vi.fn();
  spawn.mockImplementation((tool: string) => {
    const stdin = new PassThrough(),
      stdout = new PassThrough(),
      stderr = new PassThrough();
    function close(code: number) {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      stdout.end();
      stderr.end();
      child.emit('close', code);
    }
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      exitCode: null as number | null,
      signalCode: null,
      kill: () => {
        kill();
        close(1);
      },
    });
    if (tool === 'ffmpeg') {
      stdin.on('finish', () => {
        stdout.write(source.subarray(0, 13));
        stdout.write(source.subarray(13));
        close(0);
      });
    } else {
      stdin.on('data', (block: Buffer) => {
        const response = predict(block);
        if (!response) return;
        stdout.write(response.subarray(0, 17));
        stdout.write(response.subarray(17));
        if (response.length < block.length) close(0);
      });
      stdin.on('finish', () => close(0));
    }
    return child;
  });
  return { job, controller, kill, root };
}

it('keeps simultaneous speakers in order across permutations, validates cache hits and preserves exact stereo timing', async ({
  onTestFinished,
}) => {
  const first = Buffer.alloc(13 * 64000 + 8),
    second = Buffer.alloc(first.length),
    source = Buffer.alloc(first.length);
  for (let i = 0; i < source.length; i += 4) {
    const x = i % 8 === 0 ? 0.25 : -0.125,
      y = i % 24 === 0 ? 0.125 : -0.25;
    first.writeFloatLE(x, i);
    second.writeFloatLE(y, i);
    source.writeFloatLE(x + y, i);
  }
  let windows = 0;
  const { job, root } = await fixture(onTestFinished, source, (input) => {
    expect(input.length).toBe(6 * 64000);
    const from = (windows++ % 3) * 5 * 64000;
    const outputs = [first, second].map((data) => {
      const block = Buffer.alloc(input.length);
      data.copy(block, 0, from, from + input.length);
      return block;
    });
    return Buffer.concat(from === 5 * 64000 ? outputs.reverse() : outputs);
  });
  const progress: number[] = [];
  job.onProgress = (n) => progress.push(n);
  const { manifest } = await separateStems(job, speech);
  expect(progress).toEqual([0, 5 / job.duration, 10 / job.duration, 0.99, 1]);
  expect(manifest.exactReconstruction).toBe(true);
  expect(manifest.sampleCount).toBe(source.length / 8);
  expect(spawn.mock.calls[0]?.[1].slice(4)).toEqual([
    speech.model.id,
    speech.model.sha256,
    '2.8.0',
    '2',
    '48000',
    '8000',
    'mps',
    separatorPath(speech.model.id),
    'speaker-1',
    'speaker-2',
  ]);
  expect(spawn.mock.calls[1]?.[1]).toContain('0:3');
  const wav = async (dir: string, i: number) =>
    (await readFile(join(dir, 'speaker-' + i + '.wav'))).subarray(56);
  expect((await wav(job.destination, 1)).equals(first)).toBe(true);
  expect((await wav(job.destination, 2)).equals(second)).toBe(true);
  const copy = join(root, 'copy');
  await separateStems({ ...job, destination: copy }, speech);
  expect(windows).toBe(3);
  await writeFile(join(copy, 'speaker-1.wav'), 'corrupt');
  await separateStems({ ...job, destination: join(root, 'fresh') }, speech);
  expect(windows).toBe(6);
  expect((await wav(job.destination, 1)).equals(first)).toBe(true);
  await separateStems(
    { ...job, quality: 'high', destination: join(root, 'quality') },
    speech,
  );
  expect(windows).toBeGreaterThan(6);
});

it('maps all instrument planes and selects CPU without an accelerator', async ({
  onTestFinished,
}) => {
  const { model } = music;
  expect(model.roles).toEqual([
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
  ]);
  expect(
    selectSeparator({ domain: 'music', allowNonCommercial: true }, [model], {
      devices: ['cpu'],
      memoryBytes: 2 ** 30,
    }).device,
  ).toBe('cpu');
  const { job } = await fixture(onTestFinished, Buffer.alloc(80), (input) =>
    Buffer.concat(
      model.roles.map((_, i) => {
        const output = Buffer.alloc(input.length);
        output.writeFloatLE(i / 16, 4);
        return output;
      }),
    ),
  );
  job.backend = model.id;
  job.device = 'cpu';
  await expect(separateStems(job, music)).rejects.toThrow('Non-commercial');
  const { manifest } = await separateStems(
    { ...job, allowNonCommercial: true },
    music,
  );
  for (const [i, stem] of manifest.stems.entries()) {
    const data = await readFile(join(job.destination, stem.path));
    expect(data.length).toBe(136);
    expect(data.readFloatLE(60)).toBe(i / 16);
  }
});

it.for(['truncated', 'excess', 'nonfinite', 'cancelled'])(
  'cleans up %s inference',
  async (mode, { onTestFinished }) => {
    const started = Promise.withResolvers<void>();
    const { job, controller, kill, root } = await fixture(
      onTestFinished,
      Buffer.alloc(64),
      (input) => {
        started.resolve();
        if (mode === 'cancelled') return;
        if (mode === 'truncated') return Buffer.alloc(4);
        const result = Buffer.alloc(
          input.length * 2 + Number(mode === 'excess'),
        );
        if (mode === 'nonfinite') result.writeFloatLE(NaN);
        return result;
      },
    );
    const pending = separateStems(job, speech);
    if (mode === 'cancelled') {
      await started.promise;
      controller.abort(new Error('cancelled'));
    }
    await expect(pending).rejects.toThrow(new RegExp(mode, 'i'));
    if (mode === 'cancelled') expect(kill).toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  },
);

it('restarts on CPU for automatic device selection only', async ({
  onTestFinished,
}) => {
  const { job } = await fixture(onTestFinished, Buffer.alloc(128), (input) =>
    Buffer.alloc(input.length * 2),
  );
  const adapter = {
    ...speech,
    open: ((input, model, frames) => {
      if (input.device === 'mps')
        throw new AcceleratorError('unsupported accelerator');
      return speech.open(input, model, frames);
    }) as typeof speech.open,
  };
  await expect(separateStems(job, adapter)).rejects.toThrow(
    'unsupported accelerator',
  );
  const result = await separateStems(
    { ...job, allowCpuFallback: true },
    adapter,
  );
  expect(result.manifest.device).toBe('cpu');
});

it('processes a recording beyond ten minutes with fixed windows and a final partial hop', async ({
  onTestFinished,
}) => {
  const length = 601 * 8000 * 4 + 4;
  let windows = 0;
  const { job, root } = await fixture(
    onTestFinished,
    Buffer.alloc(length),
    (input) => {
      expect(input.length).toBe(6 * 8000 * 4);
      windows++;
      return Buffer.from(input);
    },
  );
  vi.stubEnv('TORCH_HOME', root);
  const { manifest } = await separateStems({
    ...job,
    channels: 1,
    backend: 'htdemucs',
    duration: length / 32000,
    device: 'cpu',
    memory: 280 * 1048576,
  });
  expect(windows).toBe(121);
  expect(manifest.sampleCount).toBe(length / 4);
  expect(manifest.exactReconstruction).toBe(true);
  expect(manifest.stems.map((stem) => stem.state)).toEqual([
    'absent',
    'absent',
  ]);
});

it('matches speakers across a silent overlap using earlier voiced windows', async ({
  onTestFinished,
}) => {
  const bytes = 6 * 64000;
  const voices = [125, 500].map((hz) => {
    const data = Buffer.alloc(bytes);
    for (let frame = 0; frame < 5 * 8000; frame++) {
      const sample = Math.sin((2 * Math.PI * frame * hz) / 8000);
      data.writeFloatLE(sample, 8 * frame);
      data.writeFloatLE(sample, 8 * frame + 4);
    }
    return data;
  });
  let window = 0;
  const { job } = await fixture(
    onTestFinished,
    Buffer.alloc(11 * 64000),
    () => {
      if (!window++) return Buffer.concat(voices);
      return Buffer.concat(
        voices
          .map((voice) =>
            Buffer.concat([Buffer.alloc(64000), voice.subarray(0, 5 * 64000)]),
          )
          .reverse(),
      );
    },
  );
  await separateStems(job, speech);
  const data = await readFile(join(job.destination, 'speaker-1.wav'));
  expect(
    data.subarray(56 + 6 * 64000).equals(voices[0]!.subarray(0, 5 * 64000)),
  ).toBe(true);
});

it('crossfades window disagreement with the same weights on both channels', async ({
  onTestFinished,
}) => {
  let window = 0;
  const source = Buffer.alloc(7 * 64000);
  for (let i = 0; i < source.length; i += 4) source.writeFloatLE(1, i);
  const { job } = await fixture(onTestFinished, source, (input) =>
    window++ ? Buffer.from(input) : Buffer.alloc(input.length),
  );
  vi.stubEnv('OPENCUT_DIALOGUE_PYTHON', '/synthetic/python');
  const { manifest } = await separateStems({
    ...job,
    backend: 'bandit-v2',
    device: 'cpu',
  });
  expect(manifest.sampleCount).toBe(56000);
  const voice = await readFile(join(job.destination, 'voice.wav'));
  const residual = await readFile(join(job.destination, 'accompaniment.wav'));
  let previous = 0,
    largestChange = 0,
    maxError = 0;
  for (let i = 56; i < voice.length; i += 8) {
    const sample = voice.readFloatLE(i);
    largestChange = Math.max(largestChange, Math.abs(sample - previous));
    maxError = Math.max(
      maxError,
      Math.abs(sample + residual.readFloatLE(i) - 1),
      Math.abs(sample - voice.readFloatLE(i + 4)),
    );
    previous = sample;
  }
  expect(voice.readFloatLE(56 + 5 * 64000)).toBe(0);
  expect(previous).toBe(1);
  expect(largestChange).toBeLessThan(0.0002);
  expect(maxError).toBeLessThan(1e-7);
});

it('rejects 11025 Hz before launching streaming workers', async ({
  onTestFinished,
}) => {
  const { job } = await fixture(onTestFinished, Buffer.alloc(64000), () =>
    Buffer.alloc(0),
  );
  for (const adapter of [speech, undefined]) {
    await expect(
      separateStems(
        {
          ...job,
          device: 'cpu',
          backend: adapter?.model.id ?? 'bandit-v2',
          rate: 11025,
        },
        adapter,
      ),
    ).rejects.toThrow('UNSUPPORTED');
    expect(spawn).not.toHaveBeenCalled();
  }
});
