import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeFile, readFile } from 'node:fs/promises';
import { compileVideo, previewVideo, renderCompiledVideo } from '@opencut/sdk';
import { testDirectory } from '../fixture-paths.js';

test(
  'Three shader samples video, changes with time and renders consistently',
  { timeout: 90000 },
  async (t) => {
    const dir = await testDirectory(t, 'shader-');
    const file = join(dir, 'edit.video.ts');
    const source = join(dir, 'red.mp4');
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=96x64:r=24:d=1',
      '-c:v',
      'libx264',
      source,
    ]);
    const compile = async (fragment: string, passes?: string[]) => {
      await writeFile(
        file,
        'export default ' +
          JSON.stringify({
            canvas: { width: 96, height: 64, frameRate: 24 },
            assets: {
              red: { kind: 'video', path: 'red.mp4' },
              overlay: {
                kind: 'graphic',
                renderer: 'three',
                durationFrames: 8,
                mediaFrames: { footage: { asset: 'red' } },
                scene: {
                  version: 1,
                  camera: { position: [0, 0, 5], target: [0, 0, 0] },
                  lights: [{ type: 'ambient', color: '#ffffff', intensity: 1 }],
                  shader: {
                    input: 'footage',
                    fragment,
                    passes,
                    parameters: [0.75],
                  },
                },
              },
            },
            tracks: [
              {
                type: 'video',
                clips: [{ at: 0, asset: 'overlay', sourceOut: 8 }],
              },
            ],
          }),
      );
      return compileVideo(file);
    };
    const video = await compile(
      'vec4 effect(vec2 uv){return vec4(0.,texture2D(uSource,uv).r*uParams[0],uFrame/8.,1.);}',
    );
    const rgb = (path: string) =>
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-i',
        path,
        '-frames:v',
        '1',
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
        'pipe:1',
      ]).subarray(0, 3);
    const frames = [];
    for (const [i, n] of [0, 6, 0].entries()) {
      const out = join(dir, i + '.png');
      await previewVideo(video).frame(n, out);
      const color = rgb(out);
      assert.ok(
        color[0]! < 10 &&
          color[1]! > 175 &&
          color[1]! < 205 &&
          Math.abs(color[2]! - n * 32) < 10,
        String([...color]),
      );
      frames.push(await readFile(out));
    }
    assert.deepEqual(frames[0], frames[2]);
    const mp4 = join(dir, 'export.mp4');
    await renderCompiledVideo(video, mp4);
    assert.ok(rgb(mp4)[1]! > 170);
    const other = await compile(
      'vec4 effect(vec2 uv){return vec4(0.,0.,1.,1.);}',
    );
    const png = join(dir, 'other.png');
    await previewVideo(other).frame(0, png);
    assert.ok(rgb(png)[2]! > 240);
    const rotate = 'vec4 effect(vec2 uv){return texture2D(uSource,uv).gbra;}';
    const chain = await compile(
      'vec4 effect(vec2 uv){return texture2D(uSource,uv);}',
      [rotate, rotate, rotate, rotate],
    );
    const multi = join(dir, 'chain.png');
    await previewVideo(chain).frame(0, multi);
    assert.ok(rgb(multi)[2]! > 240 && rgb(multi)[0]! < 10);
    const invalid = await compile('vec4 effect(vec2 uv){return missing;}');
    await assert.rejects(
      previewVideo(invalid).frame(0, join(dir, 'bad.png')),
      /shader compilation failed/i,
    );
  },
);
