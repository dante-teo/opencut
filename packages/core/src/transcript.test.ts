import { describe, expect, it } from 'vitest';
import { retargetSpeech } from './semantic-timing.js';
import { buildNarration } from './narration.js';
import {
  applyTranscriptTimings,
  transcriptCues,
  transcriptTake,
  transcriptNarrationSegments,
} from './transcript.js';
import type { Transcript } from './transcript.js';

const segment = {
  id: 'speech-1',
  start: 9,
  end: 12,
  text: '割胶哪里有这样 Fashion 哦！',
  language: 'Chinese',
  words: [],
  review: [],
};
const input = (
  part: typeof segment | Transcript['segments'][number],
): Transcript => ({
  version: 1,
  source: {
    path: '/audio.wav',
    fingerprint: { bytes: 1, sha256: 'a'.repeat(64) },
  },
  interval: { start: 9, end: 12 },
  backend: 'qwen3',
  segments: [part],
});

describe('transcript timing', () => {
  it('keeps edited mixed-language text and stable IDs, and flags missing spans', () => {
    const aligned = applyTranscriptTimings(
      segment,
      {
        text: 'ignored',
        language: 'Chinese',
        reason: null,
        words: [
          { text: '割', start: 0.1, end: 0.2 },
          { text: '胶', start: 0.2, end: 0.3 },
          { text: 'FASHION', start: 1, end: 1.5 },
          { text: '哦', start: 2.8, end: 3.2 },
        ],
      },
      true,
    );
    expect(aligned.text).toBe(segment.text);
    expect(aligned.id).toBe(segment.id);
    expect(
      aligned.words.map(({ from, to }) => aligned.text.slice(from, to)),
    ).toEqual(['割', '胶', 'Fashion']);
    expect(aligned.review).toHaveLength(2);
    const [cue] = transcriptCues(input(aligned));
    expect(cue).toMatchObject({
      start: { numerator: 9, denominator: 1 },
      text: segment.text,
    });
  });

  it('turns an aligned excerpt into narration at a new timeline placement', () => {
    const aligned = applyTranscriptTimings(
      { ...segment, text: 'Fashion！' },
      {
        text: '',
        language: 'Chinese',
        reason: null,
        words: [{ text: 'Fashion', start: 1, end: 2 }],
      },
      true,
    );
    const narration = buildNarration(
      transcriptNarrationSegments(input(aligned), 'voice.wav', {
        numerator: 4,
        denominator: 1,
      }),
    );
    expect(narration.clips[0]).toMatchObject({
      at: { numerator: 5, denominator: 1 },
      sourceIn: { numerator: 10, denominator: 1 },
      sourceOut: { numerator: 11, denominator: 1 },
    });
    expect(narration.cues[0]?.words).toEqual([
      {
        from: 0,
        to: 7,
        start: { numerator: 0, denominator: 1 },
        end: { numerator: 1, denominator: 1 },
      },
    ]);
  });
});

it('rejects external word timestamps outside their segment before rebasing', () => {
  const data = input({
    ...segment,
    words: [{ from: 0, to: 1, start: 10, end: 13 }],
  });
  data.backend = 'external';
  expect(() => transcriptTake(data)).toThrow(/speech-1.*word timing/);
});

it('uses the same clock for a replacement cue and its selected recording end', () => {
  const interval = { start: 2 / 44100, end: 44101 / 44100 };
  const take = transcriptTake({
    ...input({ ...segment, ...interval }),
    backend: 'external',
    interval,
  });
  const result = retargetSpeech({
    ...take,
    frameRate: 60,
    bindings: [
      { id: 'cut', edge: 'end' },
      { id: 'last', cue: segment.id, edge: 'end' },
    ],
  });
  expect(result.warnings).toEqual([]);
  expect(result.entries).toMatchObject([
    { marker: { fixed: 60 } },
    { marker: { fixed: 60 } },
  ]);
  expect(take.cues[0]?.end).toEqual(take.duration);
  expect(take.duration).toEqual({ numerator: 499989, denominator: 500000 });
});

it('checks blank and reviewed words strictly only for replacement takes', () => {
  const data = input({
    ...segment,
    review: ['bad alignment'],
    words: [{ from: 0, to: 1, start: 10, end: 13 }],
  });
  data.backend = 'external';
  expect(transcriptCues(data)[0]).toEqual({
    id: segment.id,
    text: segment.text,
    start: { numerator: 9, denominator: 1 },
    end: { numerator: 12, denominator: 1 },
  });
  expect(
    transcriptNarrationSegments(data, 'voice.wav', {
      numerator: 0,
      denominator: 1,
    })[0],
  ).toMatchObject({ duration: { numerator: 3, denominator: 1 } });
  expect(() => transcriptTake(data)).toThrow(/word timing/);
  data.segments[0]!.text = '  ';
  expect(() => transcriptTake(data)).toThrow(/word timing/);
  data.segments[0]!.words = [];
  expect(transcriptTake(data).cues).toEqual([]);
});
