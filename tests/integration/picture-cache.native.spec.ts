import { writeVideo } from './write-fixture.js';
import { fraction, testCanvas, testTrack } from '../fixture-values.js';
import { lavfi, singleThreadH264, firstVideoInput } from './media-args.js';
import { invokeCli, cachedDelivery } from './cli-entry.js';
import assert from 'node:assert/strict';

import { unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import {
  copyFile,
  link,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { frameTime } from '@opencut/core';
import {
  compileVideo,
  defineVideo,
  findSourceChange,
  planVideoRender,
  renderCompiledVideo,
  renderVideo,
} from '@opencut/sdk';
import {
  accountRenderFile,
  findSourceChange as findMp4SourceChange,
  readMp4FrameIndex,
  renderFileLimit,
  renderVideoTimeline,
  renderTimelineFrame,
  withRenderBudget,
  type PictureCache,
  type PictureRange,
  type VideoTimelineOptions,
} from '../../packages/media/src/index.js';
import { testDirectory, fixtureDirectory } from '../fixture-paths.js';
import { decodeAudio, sampleOnsets } from './audio-comparison.js';
import { ffmpeg, verifyVideoTimestamps } from './media-comparison.js';

const rate = fraction(60);
const picture = (path: string) =>
  ffmpeg([
    ...firstVideoInput(path),
    '-c:v',
    'rawvideo',
    '-threads',
    '1',
    '-pix_fmt',
    'yuv420p',
    '-f',
    'rawvideo',
    'pipe:1',
  ]);

test('CLI saves verified picture packets and stream copies them into an audio-only revision', async (t) => {
  const directory = await testDirectory(t, 'audio-revision-');
  const file = join(directory, 'edit.sequence.ts');
  const cache = join(directory, 'cache');
  const writeEdit = (volume: number, scale: number) =>
    writeVideo(
      file,
      defineVideo({
        canvas: {
          width: 160,
          height: 90,
          frameRate: rate,
          durationFrames: 24,
        },
        assets: {
          shot: { path: '../video-medium.mp4', kind: 'video' },
          song: { path: '../audio-tone.wav', kind: 'audio' },
        },
        tracks: [
          {
            type: 'video',
            muted: true,
            clips: [{ asset: 'shot', at: 0, sourceOut: 24, visual: { scale } }],
          },
          {
            type: 'audio',
            volume,
            clips: [{ asset: 'song', at: 0, sourceOut: 24 }],
          },
        ],
      }),
    );
  const run = (version: string, name: string) => {
    const path = join(directory, `${name}.mp4`);
    const result = invokeCli(
      [
        'render',
        file,
        '--output',
        path,
        '--picture-cache',
        cache,
        '--picture-version',
        version,
        '--json',
      ],
      { timeout: 60_000 },
    );
    return { path, result };
  };
  await writeEdit(1, 1);
  const saved = run('save', 'saved');
  assert.equal(saved.result.status, 0, saved.result.stderr);
  const id = JSON.parse(saved.result.stdout).pictureVersion.id as string;
  assert.match(id, /^[a-f0-9]{64}\.[a-f0-9]{64}$/);
  await writeEdit(0.35, 1);
  const revised = run(id, 'revised');
  assert.equal(revised.result.status, 0, revised.result.stderr);
  assert.deepEqual(JSON.parse(revised.result.stdout).pictureVersion, {
    id,
    status: 'reused',
  });
  const packetHash = (path: string) =>
    ffmpeg([
      ...firstVideoInput(path),
      '-c:v',
      'copy',
      '-f',
      'hash',
      'pipe:1',
    ]).toString();
  assert.equal(packetHash(saved.path), packetHash(revised.path));
  assert.ok(
    revised.result.stderr
      .split('\n')
      .some(
        (line) => line.startsWith('{') && JSON.parse(line).stage === 'muxing',
      ),
  );
  for (const [expected, status] of [
    ['120/2', 0],
    ['30', 1],
  ] as const) {
    const probe = invokeCli([
      'probe',
      revised.path,
      '--expect-fps',
      expected,
      '--json',
    ]);
    assert.equal(probe.status, status, probe.stderr);
    assert.deepEqual(
      JSON.parse(probe.stdout).frameRateCheck.passed,
      status === 0,
    );
  }
  verifyVideoTimestamps(revised.path, rate, 24);
  assert.notDeepEqual(
    decodeAudio(saved.path).samples,
    decodeAudio(revised.path).samples,
  );
  await writeEdit(0.35, 0.9);
  const changed = run(id, 'changed-picture');
  assert.equal(changed.result.status, 1);
  assert.match(
    changed.result.stderr,
    /Picture or video export settings changed.*Rebuild the picture/,
  );
  await writeEdit(0.35, 1);
  await writeFile(join(cache, 'picture-v1', id, 'media.mp4'), 'invalid cache');
  const corrupt = run(id, 'corrupt-picture');
  assert.equal(corrupt.result.status, 1);
  assert.match(corrupt.result.stderr, /Saved picture is missing or corrupt/);
});

test('an audio source change after composition preserves verified cached picture ranges', async (t) => {
  const directory = await testDirectory(t, 'changed-render-source-');
  const file = join(directory, 'edit.sequence.ts');
  const wav = join(directory, 'music.wav');
  const output = join(directory, 'render.mp4');
  const cache = join(directory, 'cache');
  const audio = await readFile(join(fixtureDirectory, 'audio-tone.wav'));
  await writeFile(wav, audio);
  const writeEdit = (audioRole: 'music' | 'dialogue') =>
    writeVideo(
      file,
      defineVideo({
        canvas: {
          width: 160,
          height: 90,
          frameRate: 60,
          durationFrames: 24,
        },
        assets: { music: { path: 'music.wav', kind: 'audio' } },
        tracks: [
          {
            type: 'text',
            clips: [{ at: 0, duration: 24, text: { content: 'Picture' } }],
          },
          {
            type: 'audio',
            audioRole,
            clips: [{ asset: 'music', at: 0, sourceOut: 24 }],
          },
        ],
        professionalMix: { preset: 'natural-cinematic' },
      }),
    );
  await writeEdit('music');
  const options = {
    pictureCacheDirectory: cache,
    pictureVersion: 'save',
    processing: { cacheDirectory: join(directory, 'recipes') },
  };
  for (const scenario of ['unchanged', 'changed', 'removed'] as const) {
    if (scenario === 'removed') await writeEdit('dialogue');
    const video = await compileVideo(file, options);
    await assert.rejects(
      renderCompiledVideo(video, output, {
        ...options,
        onProgress(event) {
          if (event.stage !== 'composition' || event.percent !== 100) return;
          if (scenario === 'unchanged') utimesSync(wav, 1, 1);
          else if (scenario === 'removed') unlinkSync(wav);
          else {
            audio[audio.length - 1] = audio[audio.length - 1]! ^ 1;
            writeFileSync(wav, audio);
          }
        },
      }),
      (error: unknown) => {
        const change = findSourceChange(error)?.change;
        assert.equal(change?.path, wav);
        assert.equal(
          change?.stage,
          scenario === 'removed' ? 'audio analysis' : 'audio mastering',
        );
        assert.equal(
          change?.content,
          scenario === 'removed' ? 'unknown' : scenario,
        );
        if (scenario === 'removed') {
          assert.equal(change.after, null);
          assert.ok(change.before);
          assert.ok(change.beforeSha256);
        }
        assert.equal(change?.completedPictureRanges?.length, 1);
        assert.deepEqual(change.completedPictureRanges[0], {
          startFrame: 0,
          endFrame: 24,
          status: scenario === 'unchanged' ? 'rendered' : 'reused',
        });
        return true;
      },
    );
    await assert.rejects(readFile(output), { code: 'ENOENT' });
    if (scenario === 'removed') await writeFile(wav, audio);
    const plan = await planVideoRender(file, output, options);
    assert.equal(plan.pictureRanges[0]?.status, 'reuse');
  }
  const audioStages: string[] = [];
  await renderVideo(file, output, {
    ...options,
    onProgress(event) {
      if (event.stage?.startsWith('audio-'))
        audioStages.push(`${event.stage}:${event.percent}`);
    },
  });
  assert.deepEqual(audioStages, [
    'audio-analysis:0',
    'audio-analysis:100',
    'audio-mastering:0',
    'audio-mastering:100',
  ]);
});

test('MP4 frame inspection identifies metadata-only and content changes', async (t) => {
  const directory = await testDirectory(t, 'changed-mp4-source-');
  const path = join(directory, 'input.mp4');
  const source = join(fixtureDirectory, 'video-medium.mp4');
  await copyFile(source, path);
  const checkChange = (content: string) => (error: unknown) => {
    const change = findMp4SourceChange(error)?.change;
    assert.equal(change?.path, path);
    assert.equal(change?.content, content);
    assert.notEqual(change?.before, change?.after);
    return true;
  };
  const first = await readMp4FrameIndex(path);
  utimesSync(path, 1, 1);
  await assert.rejects(first.checkSource(), checkChange('unchanged'));
  const next = await readMp4FrameIndex(path);
  await copyFile(join(fixtureDirectory, 'video-short.mp4'), path);
  await assert.rejects(next.checkSource(), checkChange('changed'));
});

test('CLI picture cache reuses shifted 60 fps picture and preserves caption and narration timing', async () => {
  const directory = await mkdtemp(join(fixtureDirectory, 'picture-cache-'));
  const file = join(directory, 'edit.sequence.ts');
  const cache = join(directory, "picture's cache");
  const recipeCache = join(directory, 'recipes');
  const render = (name: string, options: string[]) => {
    const output = join(directory, name + '.mp4');
    const result = invokeCli(
      [
        'render',
        file,
        '--encoder',
        'software',
        ...cachedDelivery(output, recipeCache),
        ...options,
      ],
      { cwd: directory, timeout: 60_000 },
    );
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return { output, stdout: result.stdout };
  };
  const cached = (name: string, options: string[] = []) => {
    const { output, stdout } = render(name, [
      '--picture-cache',
      cache,
      '--json',
      ...options,
    ]);
    const result = JSON.parse(stdout) as {
      pictureRanges: PictureRange[];
      recipeProcessing: { status: string }[];
    };
    return { output, ...result };
  };
  const frame = (n: number) => frameTime(n, rate);
  const writeEdit = (
    shift: number,
    {
      volume = 1,
      caption = 'Narration',
      scale = 1,
      fade = 4,
      exposure = 0,
      sourceIn = 12,
      dialogue = false,
      prop = false,
    } = {},
  ) =>
    writeVideo(
      file,
      defineVideo({
        canvas: { width: 160, height: 90, frameRate: rate },
        assets: {
          processed: {
            path: '../video-medium.mp4',
            kind: 'video',
            recipe: [{ type: 'frameRate', numerator: 60 }],
          },
          next: { path: 'next.mp4', kind: 'video' },
          ...(prop && {
            prop: {
              kind: 'graphic' as const,
              renderer: 'svg' as const,
              path: 'prop.svg',
            },
          }),
          voice: { path: '../audio-tone.wav', kind: 'audio' },
        },
        tracks: [
          {
            type: 'video',
            clips: [
              {
                at: 0,
                duration: 12 + shift,
                text: { content: 'Analysis', fontSize: 16 },
              },
              {
                id: 'shot',
                at: 12 + shift,
                asset: 'processed',
                sourceIn,
                sourceOut: sourceIn + 54,
                speed: fraction(3, 2),
                muted: true,
                visual: { scale },
                grade: {
                  exposure,
                  saturation: 1,
                  contrast: 1,
                  temperature: 0,
                  tint: 0,
                  curve: [],
                },
                keyframes: {
                  x: [
                    { time: frame(0), value: 0, easing: 'linear' },
                    { time: frame(36), value: 10, easing: 'linear' },
                  ],
                },
              },
              {
                id: 'next-shot',
                at: 48 + shift,
                asset: 'next',
                sourceIn: 4,
                sourceOut: 36,
                muted: true,
              },
            ],
          },
          ...(prop
            ? [
                {
                  type: 'video' as const,
                  clips: [
                    {
                      id: 'prop-clip',
                      asset: 'prop',
                      at: 28 + shift,
                      sourceOut: 20,
                    },
                  ],
                },
              ]
            : []),
          {
            type: 'audio',
            clips: [
              ...(dialogue ? [{ at: 12, asset: 'voice', sourceOut: 60 }] : []),
              { at: 18 + shift, asset: 'voice', sourceOut: 60, volume },
            ],
          },
        ],
        transitions: [
          { id: 'fade', kind: 'fade-in', clipId: 'shot', frames: fade },
        ],
        subtitles: {
          style: { fontSize: 18, y: 25 },
          cues: [
            {
              id: 'voice-cue',
              text: caption,
              start: frame(18 + shift),
              end: frame(28 + shift),
            },
          ],
        },
      }),
    );
  const spans = (ranges: PictureRange[]) =>
    ranges.map(({ startFrame, endFrame, status }) => [
      startFrame,
      endFrame,
      status,
    ]);
  const misses = (ranges: PictureRange[]) =>
    ranges
      .filter(({ status }) => status === 'rendered')
      .map(({ startFrame, endFrame }) => [startFrame, endFrame]);
  const entries = async () =>
    (await readdir(join(cache, 'picture-v1'), { withFileTypes: true }))
      .filter((item) => item.isDirectory() && /^[a-f0-9]{64}$/.test(item.name))
      .map(({ name }) => name);
  try {
    const secondSource = join(directory, 'next.mp4');
    await copyFile(join(fixtureDirectory, 'video-long.mp4'), secondSource);
    await writeEdit(0);
    const first = cached('first');
    assert.deepEqual(spans(first.pictureRanges), [
      [0, 12, 'rendered'],
      [12, 16, 'rendered'],
      [16, 18, 'rendered'],
      [18, 28, 'rendered'],
      [28, 48, 'rendered'],
      [48, 80, 'rendered'],
    ]);

    const firstEntries = await entries();
    await writeEdit(70);
    const shifted = cached('shifted');
    assert.deepEqual(spans(shifted.pictureRanges), [
      [0, 82, 'rendered'],
      [82, 86, 'reused'],
      [86, 88, 'reused'],
      [88, 98, 'reused'],
      [98, 118, 'reused'],
      [118, 150, 'reused'],
    ]);
    const newEntries = (await entries()).filter(
      (name) => !firstEntries.includes(name),
    );
    assert.equal(newEntries.length, 1);
    assert.ok(
      shifted.recipeProcessing.some(({ status }) => status === 'cache-hit'),
    );
    const reference = render('reference', []);
    verifyVideoTimestamps(shifted.output, rate, 150);
    assert.ok(
      picture(shifted.output).equals(picture(reference.output)),
      'cached picture differs from clean render',
    );
    const audio = decodeAudio(shifted.output).samples;
    assert.deepEqual(audio, decodeAudio(reference.output).samples);
    assert.ok(Math.abs(sampleOnsets(audio)[0]! - 88 / 60) < 0.01);

    await writeEdit(70, { volume: 0.5 });
    const audioEdit = cached('audio-only');
    assert.deepEqual(misses(audioEdit.pictureRanges), []);
    assert.ok(picture(audioEdit.output).equals(picture(shifted.output)));
    assert.notDeepEqual(decodeAudio(audioEdit.output).samples, audio);

    await writeEdit(70, { caption: 'Revised caption' });
    const captionEdit = cached('caption');
    assert.deepEqual(misses(captionEdit.pictureRanges), [[88, 98]]);
    assert.ok(!picture(captionEdit.output).equals(picture(shifted.output)));

    for (const [name, edit] of [
      ['framing', { scale: 0.85 }],
      ['grade', { exposure: 0.2 }],
      ['source-frames', { sourceIn: 16 }],
    ] as const) {
      await writeEdit(70, edit);
      assert.deepEqual(misses(cached(name).pictureRanges), [
        [82, 86],
        [86, 88],
        [88, 98],
        [98, 118],
      ]);
    }
    await writeEdit(70, { fade: 6 });
    assert.deepEqual(misses(cached('transition').pictureRanges), [[82, 88]]);

    const compareClean = (name: string) => {
      const incremental = cached(name);
      const clean = render(`${name}-clean`, []);
      assert.ok(
        picture(incremental.output).equals(picture(clean.output)),
        name,
      );
      assert.deepEqual(
        decodeAudio(incremental.output).samples,
        decodeAudio(clean.output).samples,
      );
      return misses(incremental.pictureRanges);
    };
    await writeEdit(80, { dialogue: true });
    assert.deepEqual(compareClean('dialogue-insertion'), [[0, 92]]);
    const drawProp = (length: number) =>
      writeFile(
        join(directory, 'prop.svg'),
        `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect x="40" y="30" width="${length}" height="8" fill="#ffaa33"/></svg>`,
      );
    await drawProp(70);
    await writeEdit(70, { prop: true });
    const longProp = cached('long-prop');
    await drawProp(30);
    assert.deepEqual(compareClean('short-prop'), [[98, 118]]);
    assert.ok(
      !picture(longProp.output).equals(
        picture(join(directory, 'short-prop.mp4')),
      ),
    );
    await writeEdit(70);
    await copyFile(join(fixtureDirectory, 'video-medium.mp4'), secondSource);
    assert.deepEqual(compareClean('changed-file'), [[118, 150]]);
    await writeFile(
      join(cache, 'picture-v1', newEntries[0]!, 'media.mkv'),
      'truncated',
    );
    const textOutput = render('text-output', ['--picture-cache', cache]);
    assert.match(textOutput.stdout, /Picture \[0, 82\): rendered/);
    assert.match(textOutput.stdout, /Picture \[118, 150\): reused/);

    const fps = ['--fps', '30000/1001', '--width', '128', '--height', '72'];
    const resampled = cached('resampled', fps);
    const resampledReference = render('resampled-reference', fps);
    verifyVideoTimestamps(resampled.output, fraction(30000, 1001), 75);
    assert.ok(
      picture(resampled.output).equals(picture(resampledReference.output)),
    );
    assert.deepEqual(
      decodeAudio(resampled.output).samples,
      decodeAudio(resampledReference.output).samples,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('picture cache preserves cross-dissolves when shifted on a fractional project clock', async () => {
  const directory = await mkdtemp(join(fixtureDirectory, 'picture-dissolve-'));
  const file = join(directory, 'edit.sequence.ts');
  const pictureCacheDirectory = join(directory, 'cache');
  const frameRate = fraction(30000, 1001);
  const writeEdit = (shift: number) =>
    writeVideo(
      file,
      defineVideo({
        canvas: { width: 160, height: 90, frameRate },
        assets: { camera: { path: '../video-medium.mp4', kind: 'video' } },
        tracks: [
          {
            type: 'video',
            clips: [
              {
                at: 0,
                duration: 8 + shift,
                text: { content: 'Intro', fontSize: 14 },
              },
              {
                id: 'outgoing',
                asset: 'camera',
                at: 8 + shift,
                sourceIn: 10,
                sourceOut: 34,
                muted: true,
                speed: fraction(3, 2),
              },
              {
                id: 'incoming',
                asset: 'camera',
                at: 24 + shift,
                sourceIn: 50,
                sourceOut: 66,
                muted: true,
              },
            ],
          },
        ],
        transitions: [
          {
            id: 'dissolve',
            kind: 'cross-dissolve',
            from: 'outgoing',
            to: 'incoming',
            frames: 6,
          },
        ],
      }),
    );
  try {
    await writeEdit(0);
    const first = await renderVideo(file, join(directory, 'first.mp4'), {
      pictureCacheDirectory,
    });
    const shift = 35;
    await writeEdit(shift);
    const revised = await renderVideo(file, join(directory, 'revised.mp4'), {
      pictureCacheDirectory,
    });
    const reference = await renderVideo(file, join(directory, 'reference.mp4'));
    assert.deepEqual(
      revised.pictureRanges,
      first.pictureRanges?.map(({ startFrame, endFrame }) => ({
        startFrame: startFrame === 0 ? 0 : startFrame + shift,
        endFrame: endFrame + shift,
        status: startFrame === 0 ? 'rendered' : 'reused',
      })),
    );
    verifyVideoTimestamps(revised.path, frameRate, 40 + shift);
    assert.ok(
      picture(revised.path).equals(picture(reference.path)),
      'cached dissolve differs from clean render',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('late export seeks preserve fractional frame boundaries and the original audio clock', async (t) => {
  const directory = await testDirectory(t, 'late-export-');
  const source = join(directory, 'source.mp4');
  ffmpeg([
    ...lavfi('testsrc2=s=160x90:r=24:d=16'),
    ...lavfi('sine=frequency=433:sample_rate=48000:duration=16'),
    '-c:v',
    'libx264',
    '-g',
    '24',
    '-threads',
    '1',
    '-c:a',
    'aac',
    source,
  ]);
  const sequential = join(directory, 'reference.mkv');
  await copyFile(source, sequential);
  const render = (path: string, name: string) => {
    const clip = {
      clipId: 'late',
      path,
      sourceStartFrame: 305,
      timelineStartFrame: 0,
      frameCount: 36,
    };
    return renderVideoTimeline({
      width: 160,
      height: 90,
      frameRate: fraction(24000, 1001),
      frameCount: clip.frameCount,
      visualClips: [clip],
      audioClips: [{ ...clip, muted: false, volume: 1, required: true }],
      output: join(directory, name),
    });
  };
  const reference = await render(sequential, 'reference.mp4');
  const actual = await render(source, 'actual.mp4');
  assert.deepEqual(picture(actual.path), picture(reference.path));
  assert.deepEqual(decodeAudio(actual.path), decodeAudio(reference.path));
});

test('ordinary footage uses the same frames in cached and sequential renders across a VFR gap', async () => {
  const directory = await mkdtemp(join(fixtureDirectory, 'picture-seek-'));
  const path = join(directory, 'gap.mp4');
  const frameRate = fraction(24000, 1001);
  try {
    ffmpeg([
      ...lavfi('testsrc2=s=160x90:r=24:d=12'),
      '-vf',
      "select='not(between(n,72,191))'",
      '-fps_mode',
      'vfr',
      ...singleThreadH264,
      '-g',
      '240',
      '-sc_threshold',
      '0',
      '-bf',
      '3',
      '-force_key_frames',
      '8,10',
      path,
    ]);
    const options: VideoTimelineOptions = {
      encoder: 'software',
      width: 160,
      height: 90,
      frameRate,
      frameCount: 156,
      visualClips: [
        {
          clipId: 'footage',
          path,
          timelineStartFrame: 0,
          sourceStartFrame: 120,
          frameCount: 156,
        },
        {
          clipId: 'in-gap',
          text: { content: 'Gap' },
          timelineStartFrame: 15,
          sourceStartFrame: 0,
          frameCount: 1,
        },
        {
          clipId: 'after-gap',
          text: { content: 'After' },
          timelineStartFrame: 145,
          sourceStartFrame: 0,
          frameCount: 5,
        },
      ],
      output: join(directory, 'reference.mp4'),
    };
    const entries = new Map<string, string>();
    const activeWriteLimits = new Map<string, number>();
    const maxTemporaryBytes = 64 * 1024 * 1024;
    const pictureCache: PictureCache = {
      backend: 'test',
      sourceIdentity: (path) => path,
      async materialize(key, encode) {
        const cached = entries.get(key);
        if (cached) return { path: cached, reused: true };
        const path = join(directory, key + '.nut');
        const limit = renderFileLimit();
        try {
          if (limit !== undefined) {
            activeWriteLimits.set(path, limit);
            assert.ok(
              [...activeWriteLimits.values()].reduce(
                (sum, bytes) => sum + bytes,
                0,
              ) <= maxTemporaryBytes,
              'active range writers must fit the cumulative scratch allowance',
            );
          }
          await encode(path);
          await accountRenderFile(path);
          entries.set(key, path);
          return { path, reused: false };
        } finally {
          activeWriteLimits.delete(path);
        }
      },
    };
    const reference = await renderVideoTimeline(options);
    const cached = await withRenderBudget(
      { maxTemporaryBytes, maxNativeBytes: 2 * 1024 ** 3 },
      () =>
        renderVideoTimeline({
          ...options,
          pictureCache,
          pictureWorkers: 4,
          output: join(directory, 'cached.mp4'),
        }),
    );
    assert.ok(picture(cached.path).equals(picture(reference.path)));
    verifyVideoTimestamps(cached.path, frameRate, 156);
    const warm = await renderVideoTimeline({
      ...options,
      pictureCache,
      output: join(directory, 'warm.mp4'),
    });
    assert.equal(warm.pictureRanges?.length, 5);
    assert.ok(warm.pictureRanges.every(({ status }) => status === 'reused'));
    assert.ok(picture(warm.path).equals(picture(reference.path)));

    const inputBytes = await readFile(path);
    const alias = join(directory, 'alias.mp4');
    await link(path, alias);
    for (const output of [path, alias]) {
      await assert.rejects(
        renderVideoTimeline({
          ...options,
          pictureCache,
          output,
          overwrite: true,
        }),
        /must not replace source media/,
      );
      assert.deepEqual(await readFile(output), inputBytes);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('upscaled delivery resumes lossless project pixels and preserves the 24 to 60 fps clock', async (t) => {
  const directory = await testDirectory(t, 'upscale-cache-');
  const file = join(directory, 'edit.sequence.ts');
  const output = join(directory, 'cached.mp4');
  ffmpeg([
    ...lavfi('testsrc2=s=1280x720:r=24:d=1'),
    ...singleThreadH264,
    join(directory, 'source.mp4'),
  ]);
  await writeVideo(
    file,
    defineVideo({
      canvas: testCanvas(1280, 720, 24, 4),
      assets: { source: { path: 'source.mp4', kind: 'video' } },
      tracks: [
        { type: 'video', clips: [{ asset: 'source', at: 0, sourceOut: 4 }] },
        {
          type: 'text',
          clips: [{ at: 2, duration: 2, text: { content: 'Second' } }],
        },
      ],
    }),
  );
  const controls = {
    processing: { cacheDirectory: join(directory, 'recipes') },
    encoder: 'software' as const,
    outputSize: { width: 3840, height: 2160 },
    outputFrameRate: rate,
  };
  const options = {
    ...controls,
    pictureCacheDirectory: join(directory, 'cache'),
    pictureWorkers: 1,
  };
  const cold = await planVideoRender(file, output, options);
  assert.equal(
    cold.storage.components.pictureIntermediates,
    1280 * 720 * 4 * 4,
  );
  const abort = new AbortController();
  await assert.rejects(
    renderVideo(file, output, {
      ...options,
      signal: abort.signal,
      onProgress(event) {
        if (event.stage === 'composition' && event.range?.startFrame === 2)
          abort.abort();
      },
    }),
    /cancelled/i,
  );
  const partial = await planVideoRender(file, output, options);
  assert.deepEqual(
    partial.pictureRanges.map((r) => r.status),
    ['reuse', 'rebuild'],
  );
  const budget = 64 * 1024 ** 2;
  const resumed = invokeCli(
    [
      'render',
      file,
      ...cachedDelivery(output, controls.processing.cacheDirectory),
      '--picture-cache',
      options.pictureCacheDirectory,
      '--width',
      '3840',
      '--height',
      '2160',
      '--fps',
      '60',
      '--encoder',
      'software',
      '--scratch-budget-bytes',
      String(budget),
      '--json',
    ],
    { timeout: 60000 },
  );
  assert.equal(resumed.status, 0, resumed.stderr);
  const report = JSON.parse(resumed.stdout);
  assert.equal(report.pictureRanges[0].status, 'reused');
  assert.ok(report.storage.observed.accountedWriteBytes > 0);
  assert.ok(report.storage.observed.accountedWriteBytes <= budget);
  const reference = await renderVideo(
    file,
    join(directory, 'reference.mp4'),
    controls,
  );
  verifyVideoTimestamps(output, rate, 10);
  assert.ok(picture(output).equals(picture(reference.path)));
});

test('long lesson plans 4K60 within 89 GiB and delivers the full clock at fixture size', async (t) => {
  const directory = await testDirectory(t, 'lesson-');
  const file = join(directory, 'lesson.sequence.ts');
  const output = join(directory, 'lesson.mp4');
  const outroStart = 21818;
  const outroFrames = 144;
  const budget = 89 * 1024 ** 3;
  const writeLesson = (width: number, height: number) =>
    writeVideo(
      file,
      defineVideo({
        canvas: testCanvas(width, height, 24, outroStart + outroFrames),
        assets: { voice: { kind: 'audio', path: 'tone.wav' } },
        tracks: [
          testTrack(
            'text',
            {
              at: 0,
              duration: outroStart,
              text: { content: 'Lesson' },
              ...(width === 1280 && { visual: { rotation: 1 } }),
            },
            { at: outroStart, duration: outroFrames, text: { content: 'End' } },
          ),
          testTrack('audio', { at: outroStart, asset: 'voice', sourceOut: 24 }),
        ],
      }),
    );
  ffmpeg([
    ...lavfi('sine=frequency=440:duration=2:sample_rate=48000'),
    join(directory, 'tone.wav'),
  ]);
  const options = {
    processing: { cacheDirectory: join(directory, 'recipes') },
    pictureCacheDirectory: join(directory, 'cache'),
    encoder: 'software' as const,
    outputFrameRate: rate,
  };
  await writeLesson(1280, 720);
  const plan = await planVideoRender(file, output, {
    ...options,
    outputSize: { width: 3840, height: 2160 },
    videoBitrateKbps: 44000,
    scratchBudgetBytes: budget,
  });
  assert.equal(plan.delivery.frameCount, 54905);
  assert.ok(plan.storage.peakScratchBytes < budget);
  assert.ok(plan.storage.components.transformIntermediates > 0);
  assert.ok(plan.storage.components.transformIntermediates <= 2 * 1024 ** 3);
  assert.equal(plan.pictureScheduling.workers, 1);
  assert.deepEqual(plan.pictureScheduling.losslessCache, {
    width: 1280,
    height: 720,
    pixelFormat: 'bgra',
  });
  assert.ok(plan.pictureRanges.length > 2);
  await writeLesson(128, 72);
  await renderVideo(file, output, options);
  verifyVideoTimestamps(output, rate, 54905);
  const tail = ffmpeg([
    '-ss',
    '908',
    '-i',
    output,
    '-map',
    '0:a:0',
    '-ar',
    '48000',
    '-ac',
    '1',
    '-f',
    'f32le',
    'pipe:1',
  ]);
  const onsets = sampleOnsets(
    new Float32Array(tail.buffer, tail.byteOffset, tail.byteLength / 4),
  );
  assert.equal(onsets.length, 1);
  assert.ok(Math.abs(908 + onsets[0]! - outroStart / 24) < 0.01);
});

test('graphic failure reports absolute timeline time and the failing clip', async (t) => {
  const directory = await testDirectory(t, 'bad-graphic-');
  await assert.rejects(
    renderTimelineFrame({
      output: join(directory, 'frame.png'),
      width: 160,
      height: 90,
      frameCount: 21962,
      frameRate: fraction(24),
      range: { startFrame: 3240, endFrame: 3241 },
      visualClips: [
        {
          clipId: 'lesson-title',
          timelineStartFrame: 3200,
          sourceStartFrame: 0,
          frameCount: 100,
          path: 'graphic',
          graphic: {
            width: 160,
            height: 90,
            durationFrames: 100,
            key: 'title',
            bundleKey: 'title',
          },
        },
      ],
      async renderGraphic() {
        throw new Error('empty caption');
      },
    }),
    /lesson-title.*02:15.000.*timeline frame 3240.*empty caption/,
  );
});
