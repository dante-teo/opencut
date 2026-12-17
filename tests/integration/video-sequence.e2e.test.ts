import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compileVideo, previewVideo, videoId } from '@opencut/sdk';
import { expect, it } from 'vitest';
import { generatedFixtures } from '../fixture-paths.js';
it('compiles two placements from .video.ts and renders the same frame as a flat definition', async () => {
  await mkdir(generatedFixtures, { recursive: true });
  const dir = await mkdtemp(join(generatedFixtures, 'sequence-'));
  try {
    const file = join(dir, 'placed.video.ts');
    const flat = join(dir, 'flat.video.ts');
    const canvas = {
      width: 160,
      height: 90,
      frameRate: 24,
      durationFrames: 24,
    };
    const text = { content: 'Hello', fontSize: 16 };
    await writeFile(
      file,
      `
      import {placeSequence, defineVideo} from '@opencut/sdk';
      const card = {tracks:[{id:'titles',type:'text',clips:[{id:'title',at:0,duration:12,text:${JSON.stringify(text)}}]}]};
      const put = (scope,at) => placeSequence(card,{scope,at,frameRate:24});
      export default defineVideo({name:'Cards',canvas:${JSON.stringify(canvas)},tracks:[...put('one',0).tracks,...put('two',12).tracks]});
    `,
    );
    await writeFile(
      flat,
      'export default ' +
        JSON.stringify({
          name: 'Cards',
          canvas,
          tracks: ['one', 'two'].map((scope, index) => ({
            id: videoId(scope, 'titles'),
            type: 'text',
            clips: [
              {
                id: videoId(scope, 'title'),
                at: index * 12,
                duration: 12,
                text,
              },
            ],
          })),
        }),
    );
    const a = await compileVideo(file);
    const b = await compileVideo(flat);
    expect(a.project.clips).toEqual(b.project.clips);
    expect(a.project.tracks).toEqual(b.project.tracks);
    const left = join(dir, 'placed.png');
    const right = join(dir, 'flat.png');
    await previewVideo(a).frame(12, left);
    await previewVideo(b).frame(12, right);
    expect((await readFile(left)).equals(await readFile(right))).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);

it('renders the local clock and sequence gain through the normal audio pipeline', async () => {
  await mkdir(generatedFixtures, { recursive: true });
  const dir = await mkdtemp(join(generatedFixtures, 'sequence-audio-'));
  try {
    const file = join(dir, 'mix.video.ts');
    const { execFileSync } = await import('node:child_process');
    const { renderCompiledVideo } = await import('@opencut/sdk');
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=2',
      join(dir, 'tone.wav'),
    ]);
    await writeFile(
      file,
      `
 import {placeSequence} from '@opencut/sdk';
 const sequence={tracks:[{type:'audio',id:'music',clips:[{id:'tone',asset:'tone',at:0,sourceOut:48}]}]};
 const put=(scope,at,volume)=>placeSequence(sequence,{scope,at,volume,frameRate:30,localFrameRate:24,speed:{numerator:2,denominator:1}});
 export default {canvas:{width:96,height:64,durationFrames:60,frameRate:30},
 assets:{tone:{kind:'audio',path:'tone.wav'}},tracks:[...put('loud',0,1).tracks,...put('soft',30,0.5).tracks]};`,
    );
    const compiled = await compileVideo(file);
    const mp4 = join(dir, 'mix.mp4');
    await renderCompiledVideo(compiled, mp4);
    const samples = execFileSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      mp4,
      '-map',
      '0:a',
      '-ac',
      '1',
      '-ar',
      '48000',
      '-f',
      's16le',
      'pipe:1',
    ]);
    function rms(start: number) {
      let energy = 0;
      for (let n = 0; n < 24000; n++)
        energy += samples.readInt16LE((start + n) * 2) ** 2;
      return Math.sqrt(energy / 24000);
    }
    expect(rms(12000)).toBeGreaterThan(100);
    expect(rms(60000) / rms(12000)).toBeCloseTo(0.5, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
