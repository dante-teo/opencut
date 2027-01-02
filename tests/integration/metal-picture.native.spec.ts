import {
  renderVideoTimeline,
  type VideoTimelineOptions,
} from '../../packages/media/dist/index.js';
import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { testDirectory } from '../fixture-paths.js';
import {
  fastSoftware,
  invokeCli,
  previewFrame,
  renderTo,
} from './cli-entry.js';
import {
  ffmpeg,
  monoFloat,
  verifyVideoTimestamps,
} from './media-comparison.js';
import { lavfi, rgbPipe, h264Yuv420 } from './media-args.js';
import { writeVideo } from './write-fixture.js';

const apple = process.platform === 'darwin' && process.arch === 'arm64';
function run(args: string[], backend: string) {
  const result = invokeCli(args, {
    env: {
      ...process.env,
      OPENCUT_PICTURE_BACKEND: backend,
      OPENCUT_PICTURE_PROFILE: '1',
    },
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stderr;
}

test(
  'Metal preserves fractional cuts, animated alpha and the delivered audio clock',
  { skip: !apple },
  async (t) => {
    const directory = await testDirectory(t, 'metal-picture-');
    const path = (name: string) => join(directory, name);
    const project = path('edit.sequence.ts');
    const rate = { numerator: 30000, denominator: 1001 };
    ffmpeg([
      ...lavfi('testsrc2=size=320x180:rate=30000/1001:duration=1'),
      ...lavfi('sine=frequency=997:sample_rate=48000:duration=1'),
      ...h264Yuv420,
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      path('source.mp4'),
    ]);
    await writeFile(
      path('overlay.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect x="56" y="24" width="128" height="80" fill="#ff3300" fill-opacity=".7"/></svg>',
    );
    const clips = [
      { asset: 'source', sourceIn: 14, sourceOut: 20, at: 0 },
      { asset: 'source', sourceIn: 1, sourceOut: 7, at: 6 },
    ];
    const definition = {
      canvas: { width: 320, height: 180, durationFrames: 12, frameRate: rate },
      assets: {
        source: { kind: 'video', path: 'source.mp4' },
        overlay: { kind: 'graphic', renderer: 'svg', path: 'overlay.svg' },
      },
      tracks: [
        { type: 'video', clips },
        {
          type: 'video',
          clips: [
            {
              asset: 'overlay',
              at: 0,
              duration: 12,
              visual: {
                rotation: 17,
                crop: { left: 0.25, right: 0, top: 0, bottom: 0 },
              },
              keyframes: {
                opacity: [0.1, 1].map((value, numerator) => ({
                  time: { numerator, denominator: 3 },
                  value,
                  easing: 'linear',
                })),
              },
            },
          ],
        },
      ],
    };
    await writeVideo(project, definition);
    const audio = ['rust', 'metal'].map((backend) => {
      const output = path(backend + '.mp4');
      const log = run([...renderTo(project, output), ...fastSoftware], backend);
      if (backend === 'metal') assert.match(log, /Metal picture 12 frames/);
      verifyVideoTimestamps(output, rate, 12);
      return ffmpeg(['-i', output, ...monoFloat]);
    });
    assert.deepEqual(audio[0], audio[1]);
    for (const frame of [0, 5, 6, 11]) {
      const [reference, gpu] = ['rust', 'metal'].map((backend) => {
        const output = path(backend + frame + '.png');
        const log = run(
          [...previewFrame(project, String(frame)), '-o', output],
          backend,
        );
        if (backend === 'metal') assert.match(log, /Metal picture 1 frames/);
        return ffmpeg(['-i', output, ...rgbPipe]);
      });
      assert.equal(reference!.length, gpu!.length);
      let error = 0;
      for (const [i, value] of reference!.entries())
        error += Math.abs(value - gpu![i]!);
      assert.ok(
        error / reference!.length < 1,
        'frame ' +
          frame +
          ' mean absolute RGB error ' +
          error / reference!.length,
      );
    }
    await writeVideo(project, {
      ...definition,
      tracks: [
        {
          type: 'video',
          clips: clips.map((clip) => ({
            ...clip,
            visual: {
              fit: 'contain',
              sourceWindow: { x: 0, y: 0, width: 160, height: 90 },
            },
          })),
        },
      ],
    });
    const log = run(
      [...previewFrame(project, '5'), '-o', path('fallback.png')],
      'metal',
    );
    assert.doesNotMatch(log, /Metal picture/);
  },
);

test(
  'a decoder refusal retries in clean scratch with the software picture path',
  { skip: !apple },
  async (t) => {
    const directory = await testDirectory(t, 'metal-fallback-');
    const path = (name: string) => join(directory, name);
    ffmpeg([
      ...lavfi('color=blue:s=640x360:d=0.2:r=25'),
      '-map',
      '0:v',
      '-map',
      '0:v',
      ...h264Yuv420,
      path('dual.mp4'),
    ]);
    const project = path('edit.sequence.ts');
    await writeVideo(project, {
      canvas: { width: 640, height: 360, frameRate: 25, durationFrames: 5 },
      assets: { v: { kind: 'video', path: 'dual.mp4' } },
      tracks: [
        { type: 'video', clips: [{ asset: 'v', at: 0, sourceOut: 5 }] },
        {
          type: 'text',
          clips: [{ at: 0, duration: 5, text: { content: 'Synthetic' } }],
        },
      ],
    });
    const output = path('fallback.mp4');
    const args = [...renderTo(project, output), ...fastSoftware];
    const before = (await readdir(directory)).sort();
    const forced = invokeCli(args, {
      env: {
        ...process.env,
        OPENCUT_PICTURE_BACKEND: 'metal',
        OPENCUT_PICTURE_PROFILE: '1',
      },
      timeout: 30_000,
    });
    assert.notEqual(forced.status, 0);
    assert.match(forced.stderr, /Ambiguous video track/);
    assert.deepEqual((await readdir(directory)).sort(), before);
    const log = run(args, '');
    assert.match(log, /Ambiguous video track/);
    verifyVideoTimestamps(output, { numerator: 25, denominator: 1 }, 5);
    assert.ok(ffmpeg(['-i', output, ...rgbPipe])[2]! > 230);
  },
);

function captionTimeline(
  output: string,
  count: number,
  png: Buffer,
  reads: string[],
): VideoTimelineOptions {
  return {
    output,
    width: 640,
    height: 360,
    frameRate: { numerator: 25, denominator: 1 },
    frameCount: count,
    quality: 'fast',
    encoder: 'software',
    visualClips: Array.from({ length: count }, (_, frame) => ({
      clipId: String(frame),
      timelineStartFrame: frame,
      sourceStartFrame: 0,
      frameCount: 1,
      text: { content: String(frame) },
    })),
    async rasterizeText(_width, _height, text) {
      reads.push(text.content);
      return {
        png: Buffer.from(png),
        x: 0,
        y: 0,
        width: 32,
        height: 32,
        warning: null,
      };
    },
  };
}

test(
  'Metal reacquires disjoint captions as they become active and retries Sharp failures',
  { skip: !apple },
  async (t) => {
    const directory = await testDirectory(t, 'metal-captions-');
    const original = process.env.OPENCUT_PICTURE_BACKEND;
    t.after(() => {
      if (original === undefined) delete process.env.OPENCUT_PICTURE_BACKEND;
      else process.env.OPENCUT_PICTURE_BACKEND = original;
    });
    const png = ffmpeg([
      ...lavfi('color=blue:s=32x32'),
      '-frames:v',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2pipe',
      'pipe:1',
    ]);
    const reads: string[] = [];
    process.env.OPENCUT_PICTURE_BACKEND = 'metal';
    const captions = captionTimeline(
      join(directory, 'captions.mp4'),
      65,
      png,
      reads,
    );
    await renderVideoTimeline(captions);
    const sequence = Array.from({ length: 65 }, (_, i) => String(i));
    assert.deepEqual(reads, [...sequence, ...sequence]);

    const idat = png.indexOf('IDAT');
    assert.ok(idat >= 4);
    const crc = idat + 4 + png.readUInt32BE(idat - 4);
    png[crc] = png[crc]! ^ 1;
    const retry = captionTimeline(join(directory, 'retry.mp4'), 2, png, []);
    await assert.rejects(renderVideoTimeline(retry), (error: Error) => {
      assert.match(error.message, /Metal raster decode failed/);
      assert.ok(error.cause instanceof Error);
      return true;
    });
    delete process.env.OPENCUT_PICTURE_BACKEND;
    await renderVideoTimeline(retry);
    verifyVideoTimestamps(retry.output, retry.frameRate, 2);
    assert.ok(ffmpeg(['-i', retry.output, ...rgbPipe])[2]! > 230);
  },
);
