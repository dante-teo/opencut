import { placeSequence, videoId, type VideoSequence } from '@opencut/sdk';
import { expect, it } from 'vitest';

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

it('accepts forwarded optional speed and gain with the same defaults as omission', () => {
  type Options = Parameters<typeof placeSequence>[1];
  function forward({ speed, volume }: Pick<Options, 'speed' | 'volume'>) {
    return placeSequence(sequence, { ...placement, speed, volume });
  }
  expect(forward({})).toEqual(placeSequence(sequence, placement));
  expect(forward({ volume: 0 }).tracks[2]).toMatchObject({ volume: 0 });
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
