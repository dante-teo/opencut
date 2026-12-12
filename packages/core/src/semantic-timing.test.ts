import { expect, it } from 'vitest';
import { createTiming } from './semantic-timing.js';
import { buildSpeechEdit, type PhrasePick } from './speech-edit.js';
import { frameTime } from './time.js';

const sec = (numerator: number, denominator = 1) => ({
  numerator,
  denominator,
});
const segment = {
  id: 'line',
  text: 'go go home!',
  language: 'en',
  start: 0,
  end: 5,
  words: [
    { from: 0, to: 2, start: 1, end: 1.5 },
    { from: 3, to: 5, start: 2, end: 2.5 },
    { from: 6, to: 10, start: 3, end: 4 },
  ],
};
const take = {
  version: 1,
  backend: 'external',
  interval: { start: 0, end: 5 },
  source: {
    path: 'demo.mov',
    fingerprint: { bytes: 1, sha256: '0'.repeat(64) },
  },
  segments: [segment],
};
const pick: PhrasePick = {
  asset: 'take',
  segment: 'line',
  id: 'intro',
  phrase: 'go go home',
};
const cut = buildSpeechEdit({ take }, [pick], sec(2));
const timing = createTiming({ frameRate: 24, cues: cut.cues });
const repeat = { occurrence: 2, count: 2 };

it('resolves the same occurrence on the source and padded story clocks', () => {
  const second = { phrase: 'go', repeat };
  const selected = buildSpeechEdit({ take }, [
    { ...pick, ...second, before: 0 },
  ]);
  expect(selected.clips[0]?.sourceIn).toEqual(sec(2));
  expect(timing.speech('cue-intro', second)).toEqual({
    text: 'go',
    start: sec(77, 25),
    end: sec(179, 50),
  });
  expect(timing.speech('cue-intro', { phrase: 'go home' }).end).toEqual(
    cut.cues[0]?.end,
  );
  expect(timing.speech('cue-intro').text).toBe('go go home!');
});

it('counts overlapping phrases across padded tokens and ignores cue styling', () => {
  const cue = {
    id: 'echo',
    text: ' go go go ',
    start: sec(1),
    end: sec(4),
    style: { font: 'brand' },
    words: [0, 1, 2].map((i) => ({
      from: i * 3,
      to: i === 2 ? 10 : i * 3 + 3,
      start: sec(i),
      end: sec(i + 1),
    })),
  };
  const clock = createTiming({ frameRate: 24, cues: [cue] });
  expect(clock.speech('echo', { phrase: 'go go', repeat })).toEqual({
    start: sec(2),
    end: sec(4),
    text: 'go go',
  });
});

it('rejects stale and partial tokens, changed counts, and ambiguous occurrences', () => {
  for (const query of [
    { phrase: 'go' },
    { phrase: 'hom' },
    { phrase: 'gone' },
    { phrase: 'GO' },
    { phrase: 'go', repeat: { occurrence: 3, count: 2 } },
    { phrase: 'go', repeat: { occurrence: 1, count: 1 } },
    { phrase: 'go', repeat: { occurrence: 0, count: 2 } },
  ]) {
    expect(() => timing.speech('cue-intro', query)).toThrow();
    expect(() => buildSpeechEdit({ take }, [{ ...pick, ...query }])).toThrow();
  }
  const flagged = { ...take, segments: [{ ...segment, review: ['realign'] }] };
  expect(() => buildSpeechEdit({ take: flagged }, [pick])).toThrow(/realign/);
  expect(() =>
    buildSpeechEdit({ take }, [{ ...pick, quote: 'go go home?' }]),
  ).toThrow(/quote changed/);
});

it('keeps whole cues usable without fabricating word timing', () => {
  const cue = { id: 'x', text: '再见', start: sec(0), end: sec(1) };
  const query = { phrase: '见' };
  const clock = createTiming({ frameRate: 24, cues: [cue] });
  expect(clock.speech('x').text).toBe(cue.text);
  expect(() => clock.speech('x', query)).toThrow(/aligned/);
  expect(() => clock.speech('y')).toThrow(/Unknown/);
  expect(() => createTiming({ frameRate: 24, cues: [cue, cue] })).toThrow(
    /Duplicate/,
  );
  const word = { from: 1, to: 2, start: sec(1, 2), end: sec(1) };
  const resolve = (words: (typeof word)[]) =>
    createTiming({ frameRate: 24, cues: [{ ...cue, words }] }).speech(
      'x',
      query,
    );
  expect(() => resolve([word])).toThrow(/unaligned/);
  expect(() => resolve([word, word])).toThrow(/Invalid/);
  expect(
    resolve([{ from: 0, to: 1, start: sec(0), end: sec(1, 2) }, word]).start,
  ).toEqual(sec(1, 2));
});

it('projects source events through trims and speed, rejects discarded events', () => {
  const clip = { at: 24, sourceIn: 12, sourceOut: 60, speed: sec(2) };
  expect(timing.sourceEvent(clip, 36)).toEqual(sec(3, 2));
  expect(timing.sourceEvent({ ...clip, at: 48, sourceIn: 36 }, 36)).toEqual(
    sec(2),
  );
  for (const point of [11, 60])
    expect(() => timing.sourceEvent(clip, point)).toThrow(/outside/);
});

it('uses exact offsets and a shared frame boundary at fractional rates', () => {
  const rate = sec(30000, 1001);
  const clock = createTiming({
    frameRate: rate,
    markers: [{ id: 'hit', name: 'Hit', frame: 60 }],
  });
  expect(() => clock.marker('missing')).toThrow(/Unknown/);
  const end = clock.marker('hit');
  const span = { start: sec(1), end };
  expect(clock.during(span).start).toEqual(sec(1));
  const window = clock.during(span, { lead: 2, tail: 1, snap: true });
  expect(window.start).toEqual(frameTime(28, rate));
  expect(window.end).toEqual(frameTime(61, rate));
  expect(window.media(5, sec(2)).sourceOut).toEqual(frameTime(71, rate));
  expect(
    clock.during({ start: 0, end: span.start }, { snap: true }).end,
  ).toEqual(clock.during(span, { snap: true }).start);
  expect(() => clock.offset(0, -1)).toThrow();
  expect(() => clock.during({ start: 2, end: 1 })).toThrow();
  expect(() =>
    clock.during({ start: sec(1, 100), end: sec(2, 100) }, { snap: true }),
  ).toThrow(/empty/);
});
