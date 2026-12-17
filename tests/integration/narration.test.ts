import { buildNarration } from '@opencut/sdk';
import { expect, it } from 'vitest';

it('replaces one narration recording and its caption while preserving other segments', () => {
  const time = (n: number) => ({ numerator: n, denominator: 2 });
  const first = {
    id: 'first',
    audio: 'a.wav',
    at: time(1),
    duration: time(2),
    transcript: 'Today',
  };
  const second = {
    id: 'second',
    audio: 'b.wav',
    at: time(6),
    duration: time(2),
    transcript: 'Later',
  };
  const original = buildNarration([first, second]);
  const rerecorded = {
    ...first,
    audio: 'new.wav',
    transcript: 'Hello!',
    duration: time(3),
    timings: [{ from: 0, to: 5, start: time(0), end: time(2) }],
  };
  const revised = buildNarration([rerecorded, second]);
  expect(revised.clips[0]).toMatchObject({
    id: original.clips[0]!.id,
    at: first.at,
    sourceOut: time(3),
  });
  expect(revised.cues[0]).toMatchObject({
    id: original.cues[0]!.id,
    start: first.at,
    end: { numerator: 2, denominator: 1 },
    text: rerecorded.transcript,
    words: rerecorded.timings,
  });
  expect(revised.assets[revised.clips[0]!.asset]?.path).toBe('new.wav');
  expect(revised.clips[1]).toEqual(original.clips[1]);
  expect(revised.cues[1]).toEqual(original.cues[1]);
  expect(() =>
    buildNarration([
      {
        ...rerecorded,
        timings: [{ from: 0, to: 5, start: time(0), end: time(4) }],
      },
    ]),
  ).toThrow(/Narration segment 'first'.*timings.*segment duration/);
});
