import { describe, expect, it } from 'vitest';
import { buildSpeechEdit, transcriptDigest } from './speech-edit.js';
import type { Transcript } from './transcript.js';

function fixture(): Transcript {
  return {
    version: 1,
    backend: 'external',
    source: {
      path: 'take.mov',
      fingerprint: { bytes: 1, sha256: '0'.repeat(64) },
    },
    interval: { start: 10, end: 15 },
    segments: [
      {
        id: 'line',
        language: null,
        start: 10,
        end: 15,
        text: '  嗯，Hello 世界！',
        review: [],
        words: [
          { from: 2, to: 3, start: 10.1, end: 10.3 },
          { from: 4, to: 9, start: 11, end: 11.3 },
          { from: 10, to: 12, start: 11.34, end: 11.9 },
        ],
      },
    ],
  };
}
const pick = {
  id: 'greeting',
  asset: 'a',
  segment: 'line',
  first: 1,
  last: 2,
  quote: 'Hello 世界！',
};

describe('speech selects', () => {
  it('packs source phrases and expands only intersecting words without renumbering', () => {
    expect(transcriptDigest(fixture()).map((row) => row.text)).toEqual([
      '嗯，',
      'Hello 世界！',
    ]);
    expect(
      transcriptDigest(fixture(), { words: true, start: 11.3, end: 11.5 }),
    ).toEqual([
      {
        segment: 'line',
        first: 2,
        last: 2,
        start: 11.34,
        end: 11.9,
        text: '世界！',
      },
    ]);
    expect(transcriptDigest(fixture(), { gap: 1 })).toHaveLength(1);
    expect(() => transcriptDigest(fixture(), { gap: -1 })).toThrow();
  });
  it('keeps offsets inside trimmed whole and partial external captions', () => {
    const input = fixture();
    const segment = input.segments[0]!;
    segment.text = ' Hello world ';
    segment.words = [
      { from: 0, to: 6, start: 10.1, end: 10.3 },
      { from: 6, to: 13, start: 11, end: 11.3 },
    ];
    const rows = transcriptDigest(input, { words: true });
    expect(rows.map((row) => row.text)).toEqual(['Hello', 'world']);
    const cut = buildSpeechEdit({ a: input }, [
      { ...pick, first: 0, last: 1, quote: 'Hello world' },
      { ...pick, id: 'tail', first: 1, last: 1, quote: 'world' },
    ]);
    expect(cut.cues[0]).toMatchObject({
      text: 'Hello world',
      words: [
        { from: 0, to: 5 },
        { from: 5, to: 11 },
      ],
    });
    expect(cut.cues[1]).toMatchObject({
      text: 'world',
      words: [{ from: 0, to: 5 }],
    });
  });

  it('uses displayed microseconds for both edges of word and phrase windows', () => {
    const input = fixture();
    const segment = input.segments[0]!;
    segment.words[0]!.end = 10.3 + 1e-10;
    segment.words[2]!.start = 11.34 - 1e-10;
    for (const words of [true, false]) {
      const rows = transcriptDigest(input, {
        start: 10.3,
        end: 11.34,
        gap: 1,
        words,
      });
      expect(rows).toEqual([
        {
          segment: 'line',
          first: 1,
          last: 1,
          start: 11,
          end: 11.3,
          text: 'Hello',
        },
      ]);
      expect(
        transcriptDigest(fixture(), {
          start: 10.3 - 1e-10,
          end: 11.34 + 1e-10,
          gap: 1,
          words,
        }),
      ).toEqual(rows);
    }
  });

  it('retimes partial captions and preserves internal word positions across takes', () => {
    const result = buildSpeechEdit(
      { a: fixture(), b: fixture() },
      [pick, { ...pick, asset: 'b', id: 'again' }],
      { numerator: 1, denominator: 2 },
    );
    expect(result.cues[0]).toMatchObject({
      id: 'cue-greeting',
      text: pick.quote,
      start: { numerator: 29, denominator: 50 },
      words: [
        { from: 0, to: 5 },
        { from: 6, to: 8, start: { numerator: 17, denominator: 50 } },
      ],
    });
    expect(result.clips[1]).toMatchObject({
      id: 'clip-again',
      at: { numerator: 8, denominator: 5 },
    });
    expect(result.end).toEqual({ numerator: 27, denominator: 10 });
    expect(result.review).toEqual([]);
  });
  it('shares a tight gap without replay and reports both short handles', () => {
    const result = buildSpeechEdit({ a: fixture() }, [
      { ...pick, last: 1, quote: 'Hello' },
      { ...pick, id: 'second', first: 2, quote: '世界！' },
    ]);
    expect(result.clips[0]!.sourceOut).toEqual(result.clips[1]!.sourceIn);
    expect(result.review.map((r) => r.reason)).toEqual([
      'limited tail',
      'limited lead',
    ]);
  });
  it('prevents stale quotes, invalid selections and duplicate IDs', () => {
    for (const p of [
      { ...pick, quote: 'old' },
      { ...pick, last: 4 },
      { ...pick, before: -1 },
      { ...pick, segment: 'missing' },
    ])
      expect(() => buildSpeechEdit({ a: fixture() }, [p])).toThrow();
    expect(() => buildSpeechEdit({ a: fixture() }, [pick, pick])).toThrow(
      /Duplicate/,
    );
  });
  it('keeps a blank review flag from authorizing an incomplete alignment', () => {
    const input = fixture();
    Object.assign(input.segments[0]!, {
      text: 'yes no',
      words: [{ from: 0, to: 3, start: 10, end: 11 }],
      review: [''],
    });
    expect(transcriptDigest(input, { words: true })).toMatchObject([
      { text: 'yes no', review: 'Alignment needs review' },
    ]);
    expect(() =>
      buildSpeechEdit({ a: input }, [
        { id: 'answer', asset: 'a', segment: 'line', first: 0, last: 0 },
      ]),
    ).toThrow(/Alignment needs review/);
  });

  it('shows ambiguous text intact and refuses precise cuts', () => {
    for (const change of [
      { review: ['uncertain'] },
      { words: [] },
      { words: fixture().segments[0]!.words.slice(1) },
      { words: [{ from: 2, to: 3, start: 9, end: 11 }] },
    ]) {
      const input = fixture();
      Object.assign(input.segments[0]!, change);
      expect(transcriptDigest(input)[0]).toMatchObject({
        review: expect.any(String),
        text: '  嗯，Hello 世界！',
      });
      expect(() => buildSpeechEdit({ a: input }, [pick])).toThrow();
    }
  });
});
