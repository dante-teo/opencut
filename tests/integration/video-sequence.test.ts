import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  compileVideo,
  placeSequence,
  previewVideo,
  videoId,
  type VideoSequence,
} from '@opencut/sdk';
import { expect, it } from 'vitest';
import { generatedFixtures } from '../fixture-paths.js';

const at = 30;
const frameRate = { numerator: 30000, denominator: 1001 };
const placement = { scope: 'intro', at, frameRate };
const time = (numerator: number) => ({ numerator, denominator: 1000 });
const sequence: VideoSequence = {
  tracks: [
    {
      id: 'camera',
      type: 'video',
      clips: [
        { id: 'a', asset: 'source', at: 0, sourceIn: 5, sourceOut: 35 },
        { id: 'b', asset: 'source', at: 30, sourceIn: 40, sourceOut: 70 },
      ],
    },
    { id: 'mask', type: 'video', clips: [] },
    {
      id: 'music',
      type: 'audio',
      clips: [
        { id: 'sound', asset: 'tone', at: time(2), duration: 50, fadeIn: 5 },
      ],
    },
  ],
  transitions: [
    { id: 'fade', kind: 'fade-in', clipId: 'a', frames: 3 },
    { id: 'cross', kind: 'cross-dissolve', from: 'a', to: 'b', frames: 4 },
  ],
  markers: [{ id: 'hit', name: 'Hit', frame: 30 }],
  visualGroups: [{ id: 'pair', tracks: ['camera', 'mask'], matte: 'mask' }],
  cues: [
    {
      id: 'words',
      start: time(2),
      end: time(500),
      text: 'hi',
      words: [{ from: 0, to: 2, start: time(0), end: time(400) }],
    },
  ],
};

it('scopes local references and offsets only timeline coordinates at 30000/1001', () => {
  const original = structuredClone(sequence);
  const placed = placeSequence(sequence, placement);
  const id = (local: string) => videoId('intro', local);
  expect(placed.tracks[0]?.clips[1]).toMatchObject({
    id: id('b'),
    asset: 'source',
    at: 60,
    sourceIn: 40,
    sourceOut: 70,
  });
  expect(placed.tracks[2]?.clips[0]).toMatchObject({
    at: time(1003),
    duration: 50,
    fadeIn: 5,
  });
  expect(placed.transitions).toMatchObject([
    { id: id('fade'), clipId: id('a') },
    { from: id('a'), to: id('b') },
  ]);
  expect(placed.visualGroups).toEqual([
    { id: id('pair'), tracks: [id('camera'), id('mask')], matte: id('mask') },
  ]);
  expect(placed.markers[0]).toMatchObject({ id: id('hit'), frame: 60 });
  expect(placed.cues[0]).toMatchObject({
    id: id('words'),
    start: time(1003),
    end: time(1501),
    words: sequence.cues![0]!.words,
  });
  expect(placeSequence(sequence, placement)).toEqual(placed);
  const nested = placeSequence(placed, { ...placement, scope: 'episode' });
  expect(nested.transitions[1]).toMatchObject({
    from: videoId('episode', id('a')),
  });
  expect(nested.markers[0]?.frame).toBe(90);
  expect(sequence).toEqual(original);
});

it('rejects missing IDs, duplicate clips, external references and unsafe shifts', () => {
  const place = (input: VideoSequence) => placeSequence(input, placement);
  const project = { ...sequence, assets: {} };
  expect(() => place(project)).toThrow(/assets/);
  expect(() => place({ tracks: [{ type: 'video', clips: [] }] })).toThrow(
    /explicit/,
  );
  expect(() =>
    place({
      ...sequence,
      tracks: [
        ...sequence.tracks,
        {
          id: 'other',
          type: 'audio',
          clips: [{ id: 'a', asset: 'tone', at: 0 }],
        },
      ],
    }),
  ).toThrow(/unique/);
  expect(() =>
    place({
      ...sequence,
      transitions: [
        { id: 't', kind: 'fade-out', clipId: 'external', frames: 3 },
      ],
    }),
  ).toThrow(/external/);
  expect(() =>
    placeSequence(sequence, { ...placement, at: Number.MAX_SAFE_INTEGER }),
  ).toThrow(/safe/);
});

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

it('converts a local clock and playback rate without retiming source trims twice', () => {
  const local: VideoSequence = {
    tracks: [
      {
        id: 'picture',
        type: 'video',
        clips: [
          {
            id: 'shot',
            at: 24,
            asset: 'asset',
            sourceIn: 12,
            sourceOut: 60,
            fadeIn: 6,
            keyframes: { x: [{ time: time(500), value: 0, easing: 'linear' }] },
          },
        ],
      },
      {
        id: 'audio',
        type: 'audio',
        volume: 0.8,
        clips: [
          {
            id: 'tone',
            asset: 'tone',
            at: 0,
            sourceOut: 48,
            gainKeys: [{ time: time(500), value: 0.4 }],
          },
        ],
      },
      {
        id: 'title',
        type: 'text',
        clips: [
          { id: 'card', at: 24, duration: 48, text: { content: 'Title' } },
        ],
      },
    ],
    transitions: [{ kind: 'fade-in', id: 'fade', clipId: 'shot', frames: 8 }],
    markers: [{ id: 'middle', frame: 24, name: 'Middle' }],
    cues: [
      {
        id: 'voice',
        text: 'hi',
        start: time(500),
        end: time(1000),
        words: [{ from: 0, to: 2, start: time(0), end: time(400) }],
      },
    ],
  };
  const options = {
    scope: 'scene',
    at: 10,
    localFrameRate: 24,
    frameRate: 30,
    speed: { numerator: 2, denominator: 1 },
    volume: 0.5,
  };
  const placed = placeSequence(local, options);
  const half = { numerator: 1, denominator: 2 };
  const quarter = { numerator: 1, denominator: 4 };
  expect(placed.tracks[0]?.clips[0]).toMatchObject({
    at: { numerator: 5, denominator: 6 },
    sourceIn: half,
    sourceOut: { numerator: 5, denominator: 2 },
    speed: options.speed,
    fadeIn: { duration: { numerator: 1, denominator: 8 } },
    keyframes: { x: [{ time: quarter }] },
  });
  expect(placed.tracks[1]).toMatchObject({
    volume: 0.4,
    clips: [{ gainKeys: [{ time: quarter }] }],
  });
  expect(placed.tracks[2]?.clips[0]).toMatchObject({
    duration: { numerator: 1, denominator: 1 },
  });
  expect(placed.markers[0]?.frame).toBe(25);
  expect(placed.transitions[0]?.frames).toBe(5);
  expect(placed.cues[0]?.words?.[0]?.end).toEqual({
    numerator: 1,
    denominator: 5,
  });
  expect(() =>
    placeSequence(
      { ...local, markers: [{ id: 'off', name: 'off', frame: 1 }] },
      options,
    ),
  ).toThrow(/whole host frames/);
});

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

it('retimes shared animation keys only once per placement', () => {
  const gainKeys = [{ time: time(500), value: 0.5 }];
  const placed = placeSequence(
    {
      tracks: [
        {
          id: 'audio',
          type: 'audio',
          clips: ['a', 'b'].map((id, i) => ({
            id,
            at: i * 30,
            asset: 'tone',
            sourceOut: 30,
            gainKeys,
          })),
        },
      ],
    },
    {
      scope: 'fast',
      at: 0,
      frameRate: 30,
      speed: { numerator: 2, denominator: 1 },
    },
  );
  expect(
    placed.tracks[0]!.clips.map((clip) => clip.gainKeys![0]!.time),
  ).toEqual(Array(2).fill({ numerator: 1, denominator: 4 }));
  expect(gainKeys[0]!.time).toEqual(time(500));
});
