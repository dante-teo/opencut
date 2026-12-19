import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { pathToFileURL } from 'node:url';
import { videoId } from '@opencut/sdk';

const { insert } = await import(pathToFileURL(process.argv[2]));
const ratio = (numerator, denominator) => ({ numerator, denominator });
const assets = {
  shot: { kind: 'video', path: 'shot.mp4' },
  card: { kind: 'image', path: 'card.png' },
  mark: { kind: 'graphic', renderer: 'svg', path: 'mark.svg' },
};
const picture = ['shot', 'card', 'mark'].map((asset, i) => ({
  id: asset,
  asset,
  at: 48 * i,
  sourceIn: 12,
  sourceOut: 60,
}));
const sequence = {
  tracks: [
    { id: 'picture', type: 'video', clips: picture },
    { id: 'mask', type: 'video', clips: [] },
    { id: 'music', type: 'audio', clips: [], volume: 0.8 },
  ],
  markers: [{ id: 'arrival', name: 'Arrival', frame: 24 }],
  transitions: [{ id: 'fade', kind: 'fade-in', clipId: 'shot', frames: 8 }],
  visualGroups: [{ id: 'group', tracks: ['picture', 'mask'], matte: 'mask' }],
  cues: [
    {
      id: 'subtitle',
      text: 'Hi',
      start: ratio(1, 2),
      end: ratio(1, 1),
      words: [{ from: 0, to: 2, start: ratio(0, 1), end: ratio(1, 4) }],
    },
  ],
};
const options = {
  scope: 'part',
  at: 15,
  hostRate: 30,
  localRate: 24,
  speed: ratio(2, 1),
  volume: 0.5,
};
const id = (local) => videoId('part', local);
const place = () =>
  insert(
    globalThis.structuredClone(sequence),
    globalThis.structuredClone(assets),
    { ...options },
  );
const checks = [
  () => {
    const shot = place().tracks[0].clips[0];
    assert.deepEqual(
      [shot.id, shot.at, shot.asset, shot.sourceIn, shot.sourceOut, shot.speed],
      [id('shot'), ratio(1, 2), 'shot', ratio(1, 2), ratio(5, 2), ratio(2, 1)],
    );
  },
  () => {
    const clips = place().tracks[0].clips;
    for (const [index, key] of ['card', 'mark'].entries()) {
      const still = clips[index + 1];
      assert.deepEqual(
        [still.id, still.asset, still.sourceIn, still.sourceOut, still.speed],
        [id(key), key, ratio(1, 2), ratio(3, 2), undefined],
      );
    }
  },
  () => {
    const clock = {
      ...options,
      hostRate: ratio(30000, 1001),
      localRate: ratio(24000, 1001),
    };
    const marker = (frame) =>
      insert(
        { tracks: [], markers: [{ id: 'm', name: 'M', frame }] },
        {},
        clock,
      );
    assert.equal(marker(24).markers[0].frame, 30);
    assert.throws(() => marker(1), /whole host frames/);
  },
  () => {
    const p = place();
    assert.deepEqual(p.transitions, [
      { id: id('fade'), kind: 'fade-in', clipId: id('shot'), frames: 5 },
    ]);
    assert.deepEqual(p.visualGroups, [
      {
        id: id('group'),
        tracks: [id('picture'), id('mask')],
        matte: id('mask'),
      },
    ]);
  },
  () => {
    const cue = place().cues[0];
    assert.deepEqual(
      [cue.id, cue.start, cue.end, cue.words[0].start, cue.words[0].end],
      [id('subtitle'), ratio(3, 4), ratio(1, 1), ratio(0, 1), ratio(1, 8)],
    );
  },
  () => {
    const p = place();
    const n = insert(p, assets, {
      ...options,
      scope: 'nested',
      localRate: 30,
      speed: ratio(1, 1),
    });
    assert.deepEqual(
      [
        p.tracks[2].volume,
        n.tracks[2].volume,
        n.tracks[0].clips.map((c) => c.asset),
      ],
      [0.4, 0.2, ['shot', 'card', 'mark']],
    );
  },
  () => {
    const s = globalThis.structuredClone(sequence);
    const a = globalThis.structuredClone(assets);
    const first = insert(s, a, { ...options });
    const next = insert(s, a, { ...options });
    assert.deepEqual(first, next);
    first.cues[0].words[0].to = 1;
    first.tracks[0].clips.length = 0;
    assert.equal(next.cues[0].words[0].to, 2);
    assert.equal(next.tracks[0].clips.length, 3);
    assert.deepEqual(s, sequence);
    assert.deepEqual(a, assets);
  },
];
console.log(
  JSON.stringify(
    checks.map((check) => {
      try {
        check();
        return true;
      } catch (err) {
        return String(err);
      }
    }),
  ),
);
