import { lavfi } from './media-args.js';
import { writeVideo } from './write-fixture.js';
import { testCanvas, testTrack } from '../fixture-values.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  compileVideo,
  inspectVideoMix,
  previewVideo,
  renderCompiledVideo,
  runAudioOperation,
  type AudioEffect,
} from '@opencut/sdk';
import { testDirectory } from '../fixture-paths.js';

function ffmpeg(...args: string[]) {
  return execFileSync(
    'ffmpeg',
    ['-nostdin', '-v', 'error', '-xerror', ...args],
    { maxBuffer: 4000000 },
  );
}
function cli(...args: string[]) {
  return JSON.parse(
    execFileSync(
      process.execPath,
      ['apps/cli/dist/index.js', ...args, '--json'],
      { encoding: 'utf8' },
    ),
  ) as unknown;
}
function samples(path: string) {
  const data = ffmpeg(
    '-i',
    path,
    '-map',
    '0:a',
    '-ac',
    '1',
    '-ar',
    '48000',
    '-f',
    'f32le',
    '-',
  );
  return new Float32Array(data.buffer, data.byteOffset, data.length / 4);
}
function rms(signal: Float32Array, at: number, length = 0.05) {
  const values = signal.subarray(
    Math.round(at * 48000),
    Math.round((at + length) * 48000),
  );
  return Math.sqrt(values.reduce((sum, x) => sum + x * x, 0) / values.length);
}
function definition(
  effects: AudioEffect[],
  bus: AudioEffect[],
  { sourceOut = 60, muted = false } = {},
) {
  return (
    'export default ' +
    JSON.stringify({
      canvas: { width: 160, height: 90, frameRate: 30, durationFrames: 60 },
      assets: { take: { kind: 'audio', path: 'take.wav' } },
      tracks: [
        {
          id: 'voice',
          type: 'audio',
          ...(bus.length && { audioBus: { id: 'group', effects: bus } }),
          clips: [
            { id: 'event', asset: 'take', at: 0, sourceOut, muted, effects },
          ],
        },
      ],
    })
  );
}

test('audio findings map a cropped timeline range back to the trimmed source', async (t) => {
  const dir = await testDirectory(t, 'analysis-');
  const file = join(dir, 'take.video.ts');
  ffmpeg(...lavfi('sine=f=448:r=48000:d=2'), join(dir, 'tone.wav'));
  await writeVideo(file, {
    canvas: testCanvas(160, 90, 30, 60),
    assets: { tone: { kind: 'audio', path: 'tone.wav' } },
    tracks: [
      testTrack('audio', {
        id: 'note',
        asset: 'tone',
        at: 6,
        sourceIn: 15,
        sourceOut: 60,
      }),
    ],
  });
  const result = await runAudioOperation('analyze', {
    definition: file,
    request: {
      version: 1,
      scope: { kind: 'clip', id: 'note', startSample: 12000, endSample: 60000 },
      categories: ['pitch'],
    },
  });
  assert.equal(result.status, 'complete', JSON.stringify(result.warnings));
  assert.ok(Array.isArray(result.findings) && result.findings.length);
  // The source starts nine frames later than its placement at 1,600 samples per frame.
  for (const finding of result.findings) {
    assert.deepEqual(finding.entities, [{ kind: 'clip', id: 'note' }]);
    assert.ok(finding.startSample >= 12000 && finding.endSample <= 60000);
    assert.deepEqual(finding.sourceRanges, [
      {
        sourceId: result.sources[0]!.sha256,
        startSample: finding.startSample + 14400,
        endSample: finding.endSample + 14400,
      },
    ]);
  }
});

test('CLI inspects octave levels, patches effects without changing the original, and respects order and bypass', async (t) => {
  const dir = await testDirectory(t, 'studio-');
  const file = join(dir, 'mix.video.ts');
  const wav = join(dir, 'take.wav');
  ffmpeg(...lavfi('sine=f=1000:r=48000:d=2'), wav);
  const original = await readFile(wav);
  const eq: AudioEffect = { type: 'eq', frequency: 1000, q: 3, db: 15 };
  const compressor: AudioEffect = {
    type: 'compressor',
    threshold: -24,
    ratio: 8,
    attackMs: 3,
    releaseMs: 70,
    detection: 'peak',
  };
  const bus: AudioEffect[] = [{ type: 'limiter', ceiling: -1, enabled: false }];
  const source = definition([], bus);
  await writeFile(file, source);
  const dry = await inspectVideoMix(await compileVideo(file));
  assert.deepEqual(cli('mix', 'inspect', file), dry);
  assert.equal(
    dry.spectrum.toSorted((a, b) => b.rmsDbfs! - a.rmsDbfs!)[0]!.centerHz,
    1000,
  );
  assert.ok(Math.abs(dry.crestFactorDb! - 3) < 2);
  async function patch(name: string, effects: AudioEffect[]) {
    const edit = join(dir, name + '.json');
    const output = join(dir, name + '.video.ts');
    await writeFile(
      edit,
      JSON.stringify({
        operations: [
          { operation: 'audio-effects', id: 'event', effects },
          {
            operation: 'bus-effects',
            id: 'group',
            effects: [{ type: 'limiter', ceiling: -6 }],
          },
        ],
      }),
    );
    cli('timeline', 'patch', file, '--edit', edit, '--output', output);
    return inspectVideoMix(await compileVideo(output));
  }
  const first = await patch('eq-first', [eq, compressor]);
  const second = await patch('eq-last', [compressor, eq]);
  assert.ok(second.rmsDbfs! - first.rmsDbfs! > 6);
  assert.ok(second.samplePeakDbfs! < -5);
  const bypass = await patch('off', [{ ...eq, enabled: false }]);
  assert.ok(Math.abs(bypass.rmsDbfs! - dry.rmsDbfs!) < 0.05);
  assert.equal(await readFile(file, 'utf8'), source);
  assert.deepEqual(await readFile(wav), original);
});

test('noise cleanup stays in sync, bus echoes and convolution survive a range preview after clip end', async (t) => {
  const dir = await testDirectory(t, 'tails-');
  const file = join(dir, 'mix.video.ts');
  ffmpeg(
    ...lavfi(
      'aevalsrc=if(between(t\\,0.70\\,0.79)\\,0.2*sin(2*PI*500*t)\\,0):s=48000:d=1',
    ),
    join(dir, 'take.wav'),
  );
  await writeFile(
    file,
    definition(
      [
        {
          type: 'noise-reduction',
          floorDb: -55,
          reductionDb: 8,
          adaptive: false,
        },
        { type: 'eq', shape: 'high-shelf', frequency: 3200, db: 1 },
        { type: 'de-esser', amount: 0.2, frequency: 0.5, maximum: 0.4 },
      ],
      [
        { type: 'delay', timeMs: 400, mix: 0.5, repeats: 2, feedback: 0.5 },
        { type: 'reverb', mix: 0.25, decayMs: 750 },
        { type: 'limiter', ceiling: -2, attackMs: 3, releaseMs: 60 },
      ],
      { sourceOut: 30 },
    ),
  );
  const video = await compileVideo(file);
  const output = join(dir, 'full.mp4');
  const range = join(dir, 'range.mp4');
  await renderCompiledVideo(video, output);
  await previewVideo(video).clip({ startFrame: 30, endFrame: 60 }, range);
  const full = samples(output),
    partial = samples(range);
  const onset = full.findIndex((x) => Math.abs(x) > 0.02);
  assert.ok(Math.abs(onset - 33600) < 20, String(onset));
  assert.ok(rms(full, 0.81) > 0.0001);
  for (const start of [1.11, 1.51]) {
    assert.ok(rms(full, start) > 0.01);
    assert.ok(Math.abs(rms(full, start) / rms(partial, start - 1) - 1) < 0.03);
  }
  assert.ok(Math.abs(rms(full, 1.11) / rms(full, 1.51) - 2) < 0.1);
  assert.deepEqual(await inspectVideoMix(video), await inspectVideoMix(video));
});

test('spectral cleanup lowers a seeded noise floor and silence reports null levels', async (t) => {
  const dir = await testDirectory(t, 'noise-');
  const file = join(dir, 'noise.video.ts');
  ffmpeg(
    ...lavfi('anoisesrc=r=48000:d=2:seed=3:amplitude=0.005'),
    join(dir, 'take.wav'),
  );
  async function inspect(effects: AudioEffect[]) {
    await writeFile(file, definition(effects, []));
    return inspectVideoMix(await compileVideo(file), {
      audioSampleRate: 44100,
      audioChannels: 1,
    });
  }
  const dry = await inspect([]);
  const wet = await inspect([
    { type: 'noise-reduction', floorDb: -40, reductionDb: 12, adaptive: false },
  ]);
  assert.ok(wet.rmsDbfs! < dry.rmsDbfs! - 5, JSON.stringify([dry, wet]));
  await writeFile(file, definition([], [], { muted: true }));
  const silent = await inspectVideoMix(await compileVideo(file));
  assert.equal(silent.samplePeakDbfs, null);
  assert.equal(silent.crestFactorDb, null);
  assert.ok(silent.spectrum.every((band) => band.rmsDbfs === null));
});

test('zero feedback keeps only the first delay tap', async (t) => {
  const dir = await testDirectory(t, 'zero-feedback-');
  const file = join(dir, 'delay.video.ts');
  ffmpeg(...lavfi('sine=f=600:r=48000:d=0.2'), join(dir, 'take.wav'));
  await writeFile(
    file,
    definition(
      [],
      [{ type: 'delay', timeMs: 400, mix: 0.5, repeats: 5, feedback: 0 }],
      { sourceOut: 6 },
    ),
  );
  const output = join(dir, 'delay.mp4');
  await renderCompiledVideo(await compileVideo(file), output);
  const signal = samples(output);
  assert.ok(rms(signal, 0.04) > 0.01);
  assert.ok(Math.abs(rms(signal, 0.44) / rms(signal, 0.04) - 0.5) < 0.03);
  assert.ok(rms(signal, 0.84) < 0.0001);
});

test('a bypassed EQ preserves the tempo and compressor across a split', async (t) => {
  const dir = await testDirectory(t, 'bypass-split-');
  ffmpeg(...lavfi('sine=f=413:r=48000:d=1'), join(dir, 'take.wav'));
  const compressor = {
    type: 'compressor',
    threshold: -35,
    ratio: 6,
    attackMs: 90,
  };
  const bypass = { type: 'eq', frequency: 3000, db: 12, enabled: false };
  async function render(name: string, extra: (typeof bypass)[]) {
    const file = join(dir, name + '.video.ts');
    const output = join(dir, name + '.mp4');
    const speed = { numerator: 1, denominator: 2 };
    const clips = [
      { asset: 'take', at: 0, sourceOut: 15, speed, effects: [compressor] },
      {
        asset: 'take',
        at: 30,
        sourceIn: 15,
        sourceOut: 30,
        speed,
        effects: [...extra, compressor],
      },
    ];
    await writeFile(
      file,
      'export default ' +
        JSON.stringify({
          canvas: { width: 160, height: 90, frameRate: 30, durationFrames: 60 },
          assets: { take: { kind: 'audio', path: 'take.wav' } },
          tracks: [{ type: 'audio', clips }],
        }),
    );
    await renderCompiledVideo(await compileVideo(file), output);
    return ffmpeg('-i', output, '-map', '0:a', '-f', 'f32le', '-');
  }
  const reference = await render('reference', []);
  const bypassed = await render('bypassed', [bypass]);
  assert.ok(reference.length > 0 && reference.equals(bypassed));
});
