import { createDelivery } from './video-delivery.js';
import { expect, it } from 'vitest';
import { createTiming, retargetSpeech } from './semantic-timing.js';
import { buildSpeechEdit, type PhrasePick } from './speech-edit.js';
import { frameTime } from './time.js';
import { resolveTiming, timingRef, type TimingGraph } from './named-timing.js';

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

const after = (anchor: string, offset = 0) =>
  ({ anchor, offset, boundary: 'end', clock: 'delivery' }) as const;
const length = { frames: 10, clock: 'delivery' } as const;
const graph = (entries: TimingGraph['entries']) =>
  resolveTiming({
    authorRate: sec(30000, 1001),
    deliveryRate: sec(60000, 1001),
    entries,
  });
it('resolves forward references, gaps, overlaps and backwards end constraints exactly', () => {
  const entries: TimingGraph['entries'] = [
    { id: 'c', end: after('b', 8), duration: length },
    { id: 'b', start: after('a', 3), duration: length },
    { id: 'a', start: { fixed: 1, clock: 'author' }, duration: length },
  ];
  const result = graph(entries);
  expect(result.timing).toEqual(graph(entries.reverse()).timing);
  expect(
    result.timing.positions.map((p) => [p.startFrame, p.endFrame]),
  ).toEqual([
    [2, 12],
    [15, 25],
    [23, 33],
  ]);
  expect(result.clip('a').at).toEqual(sec(1001, 30000));
});
it('rejects unresolved and incompatible graphs before rendering', () => {
  const link = (id: string, target: string) => ({
    id,
    start: after(target),
    duration: length,
  });
  let rendered = false;
  const render = (entries: TimingGraph['entries']) => {
    graph(entries);
    rendered = true;
  };
  expect(() => render([link('a', 'missing')])).toThrow(
    'a.start -> missing.end',
  );
  expect(() =>
    render([link('a', 'b'), link('b', 'c'), link('c', 'a')]),
  ).toThrow(
    'a.start -> b.end -> b.start -> c.end -> c.start -> a.end -> a.start',
  );
  expect(() =>
    render([
      { id: 'a', start: { fixed: 0, clock: 'author' }, duration: length },
      { ...link('b', 'a'), end: after('a', 3) },
    ]),
  ).toThrow('b, a');
  expect(rendered).toBe(false);
});
it('resolves an end via a marker relative to the same clip start', () => {
  const result = graph([
    {
      id: 'scene',
      start: { fixed: 0, clock: 'delivery' },
      end: {
        anchor: 'landing',
        boundary: 'marker',
        clock: 'delivery',
        offset: 10,
      },
    },
    {
      id: 'landing',
      name: 'Landing',
      marker: {
        anchor: 'scene',
        boundary: 'start',
        clock: 'delivery',
        offset: 30,
      },
    },
  ]);
  expect(result.timing.positions[1]).toMatchObject({
    startFrame: 0,
    endFrame: 40,
  });
});
it('walks deep forward marker chains without recursion', () => {
  const result = graph(
    Array.from({ length: 6000 }, (_, i) => ({
      id: `m${i}`,
      name: 'Event',
      marker:
        i === 5999
          ? { fixed: 0, clock: 'delivery' }
          : {
              anchor: `m${i + 1}`,
              boundary: 'marker',
              offset: 1,
              clock: 'delivery',
            },
    })),
  );
  expect(result.markers[0]?.frame).toBe(5999);
});

const go = {
  cue: 'line',
  selection: { phrase: 'go', repeat },
  edge: 'start' as const,
};
const bindings = [
  { ...go, id: 'reaction', offset: -2 },
  { ...go, id: 'release', edge: 'end' as const },
  { ...go, id: 'caption', lockedFrame: 130 },
  { id: 'cut', edge: 'end' as const },
];
function recording(second: number) {
  return {
    frameRate: 60,
    at: 10,
    duration: sec(second + 1),
    bindings,
    cues: [
      {
        id: 'line',
        text: 'go go',
        start: sec(0),
        end: sec(second + 1),
        words: [
          { from: 0, to: 2, start: sec(1), end: sec(2) },
          { from: 3, to: 5, start: sec(second), end: sec(second * 2 + 1, 2) },
        ],
      },
    ],
  };
}
it('retargets edges and adjustments independently while retaining a locked caption', () => {
  const frames = (second: number) => {
    const { entries, warnings } = retargetSpeech(recording(second));
    const graph = resolveTiming({
      authorRate: 30,
      deliveryRate: 60,
      entries: [
        ...entries,
        {
          id: 'title',
          start: { anchor: 'caption', boundary: 'marker', clock: 'delivery' },
          duration: { frames: 30, clock: 'delivery' },
        },
      ],
    });
    return {
      warnings,
      frames: graph.timing.positions.map((p) => [
        p.id,
        p.startFrame,
        p.endFrame,
      ]),
    };
  };
  expect(frames(2)).toEqual({
    warnings: [],
    frames: [
      ['caption', 130, 130],
      ['cut', 190, 190],
      ['reaction', 128, 128],
      ['release', 160, 160],
      ['title', 130, 160],
    ],
  });
  expect(frames(4)).toMatchObject({
    warnings: [
      {
        kind: 'locked-conflict',
        binding: { id: 'caption' },
        requestedFrame: 250,
        retainedFrame: 130,
      },
    ],
    frames: [
      ['caption', 130, 130],
      ['cut', 310, 310],
      ['reaction', 248, 248],
      ['release', 280, 280],
      ['title', 130, 160],
    ],
  });
});
it('leaves missing, ambiguous and stale matches unresolved', () => {
  const result = retargetSpeech({
    ...recording(4),
    bindings: [
      { ...go, id: 'missing', selection: { phrase: 'gone' } },
      { ...go, id: 'ambiguous', selection: { phrase: 'go' } },
      {
        ...go,
        id: 'stale',
        selection: { phrase: 'go', repeat: { occurrence: 2, count: 3 } },
      },
    ],
  });
  expect(result.entries).toEqual([]);
  expect(result.warnings).toMatchObject(
    ['missing', 'ambiguous', 'stale'].map((id) => ({
      kind: 'unresolved-event',
      binding: { id },
      reason: expect.stringContaining('line: found'),
    })),
  );
});
it('uses recording duration without inventing alignment or dropping locks', () => {
  const result = retargetSpeech({ ...recording(6), cues: [] });
  expect(result.entries).toMatchObject([
    { id: 'caption', marker: { fixed: 130 } },
    { id: 'cut', marker: { fixed: 430 } },
  ]);
  expect(result.warnings.map((w) => w.binding.id)).toEqual([
    'reaction',
    'release',
    'caption',
  ]);
});
it('rejects malformed and unordered take data even without selections', () => {
  const data = { ...recording(4), bindings: [] };
  expect(() => retargetSpeech({ ...data, duration: sec(4) })).toThrow(/line/);
  expect(() => retargetSpeech({ ...data, duration: sec(1, 0) })).toThrow();
  const cue = data.cues[0]!;
  expect(() =>
    retargetSpeech({ ...data, cues: [cue, { ...cue, id: 'later' }] }),
  ).toThrow(/later/);
  cue.words.reverse();
  expect(() => retargetSpeech(data)).toThrow(/line/);
});

it('rejects speech IDs that cannot become project markers', () => {
  expect(() =>
    retargetSpeech({
      frameRate: 60,
      duration: 120,
      bindings: [{ id: 'cut:next', edge: 'end' }],
    }),
  ).toThrow(/stable ID/);
});

it('keeps new speech on the delivery grid after conversion', () => {
  const converted = createDelivery({
    canvas: { width: 1080, height: 1920, frameRate: 30, durationFrames: 120 },
    assets: {},
    tracks: [],
    timing: {
      authorRate: 60,
      deliveryRate: 30,
      entries: [
        {
          id: 'original',
          name: 'original',
          marker: { fixed: 119, clock: 'author' },
        },
      ],
    },
  }).timing!;
  const { entries } = retargetSpeech({
    frameRate: 60,
    duration: 120,
    bindings: [
      { id: 'lock', edge: 'end', lockedFrame: 119 },
      { id: 'early', edge: 'end', offset: -3 },
    ],
  });
  const result = resolveTiming({
    ...converted,
    entries: [
      ...converted.entries,
      ...entries,
      {
        id: 'caption',
        start: { anchor: 'lock', boundary: 'marker', clock: 'delivery' },
        duration: { frames: 30, clock: 'delivery' },
      },
    ],
  });
  expect(
    result.timing.positions.map((p) => [p.id, p.startFrame, p.endFrame]),
  ).toEqual([
    ['caption', 119, 149],
    ['early', 117, 117],
    ['lock', 119, 119],
    ['original', 120, 120],
  ]);
});

it('moves linked reactions and caption spans on the requested clocks', () => {
  for (const frames of [30, 60]) {
    const line = timingRef('line');
    const hit = timingRef('payment', 'delivery');
    const cut = resolveTiming({
      authorRate: 30,
      deliveryRate: 60,
      entries: [
        {
          id: 'line',
          start: { fixed: 0, clock: 'author' },
          duration: { frames, clock: 'author' },
        },
        { id: 'payment', name: 'Payment', marker: line.end(12) },
        { id: 'effect', start: hit.marker(-2), duration: length },
        { id: 'reaction', start: line.start(), end: line.end() },
      ],
    });
    expect(cut.span('line')).toEqual(cut.span('reaction'));
    expect(cut.span('line').end).toEqual(sec(frames / 30));
    expect(cut.markers[0]?.frame).toBe(frames * 2 + 24);
    expect(
      cut.timing.positions.find((p) => p.id === 'effect')?.startFrame,
    ).toBe(frames * 2 + 22);
    expect(() => cut.span('payment')).toThrow(/Unknown timed clip/);
  }
});
