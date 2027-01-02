import {
  adjacentBoundary,
  frameContext,
  visibleMarkers,
} from '../../apps/preview-web/src/timeline-layout.js';
import { expect, it } from 'vitest';
import {
  preferredVersion,
  revisionLabel,
  previewState,
  nextPlaybackFrame,
  loopRange,
  setLoopMark,
  type Version,
  type Snapshot,
} from '../../apps/preview-web/src/protocol.js';
const shown: Version = {
  generation: 1,
  revision: 'one',
  full: null,
  baseGeneration: null,
  diff: {
    items: [],
    tracks: [],
    splits: [],
    joins: [],
    ripples: [],
    settings: false,
    markers: false,
  },
  timeline: {
    name: 'first',
    frameRate: { numerator: 30, denominator: 1 },
    frameCount: 60,
    width: 320,
    height: 180,
    tracks: [],
    markers: [],
  },
};
const candidate = {
  ...shown,
  revision: 'two',
  generation: 2,
  timeline: { ...shown.timeline, name: 'next' },
};
const snapshot: Snapshot = {
  candidate,
  lastGood: shown,
  error: null,
  sessionId: 'test',
  generation: 2,
  protocol: 1,
};
it('keeps the displayed timeline until the candidate is ready', () => {
  const state = {
    snapshot,
    shown,
    recording: false,
    playing: false,
    message: '',
    localError: '',
  };
  expect(preferredVersion(snapshot, shown, false, undefined)).toBe(candidate);
  expect(previewState(state)).toMatchObject({
    updating: true,
    model: shown.timeline,
    pending: candidate,
  });
  expect(previewState({ ...state, localError: 'failed' }).status).toBe('');
  expect(previewState({ ...state, recording: true }).pending).toBeNull();
});
it('keeps review playback disabled until a complete revision is available', () => {
  const review = { ...snapshot, review: true, lastGood: null };
  expect(preferredVersion(review, null, false, undefined)).toBeNull();
  expect(
    previewState({
      snapshot: review,
      shown: null,
      playing: false,
      recording: false,
      message: '',
      localError: '',
    }),
  ).toMatchObject({
    canPlay: false,
    placeholder: 'Preparing the full video for review…',
  });
  expect(
    preferredVersion({ ...snapshot, review: true }, shown, false, undefined),
  ).toBe(shown);
});
it('records only the requested generation', () => {
  expect(preferredVersion(snapshot, shown, true, 1)).toBe(shown);
  expect(preferredVersion(snapshot, shown, true, 2)).toBe(candidate);
  expect(
    preferredVersion(
      { ...snapshot, candidate: { ...candidate, revision: null } },
      shown,
      false,
      undefined,
    ),
  ).toBe(shown);
});
it('maps inclusive loop marks across frame rates and shorter revisions', () => {
  const rate = shown.timeline.frameRate;
  const start = { frame: 12, rate };
  const last = { frame: 29, rate };
  const model = {
    ...shown.timeline,
    frameRate: { numerator: 60, denominator: 1 },
  };
  expect(loopRange({ start: null, last: null }, model)).toBeNull();
  expect(loopRange({ start, last: null }, model)).toEqual({
    start: 24,
    end: 60,
  });
  expect(loopRange({ start, last }, { ...model, frameCount: 90 })).toEqual({
    start: 24,
    end: 60,
  });
  expect(loopRange({ start: null, last }, shown.timeline)).toEqual({
    start: 0,
    end: 30,
  });
  expect(loopRange({ start, last }, { ...model, frameCount: 40 })).toEqual({
    start: 24,
    end: 40,
  });
  expect(loopRange({ start, last }, { ...model, frameCount: 0 })).toBeNull();
});

it('replaces a crossed mark even when a shorter cut clamps both marks to its last frame', () => {
  const rate = shown.timeline.frameRate;
  const start = { frame: 48, rate };
  const last = { frame: 59, rate };
  const short = { ...shown.timeline, frameCount: 30 };
  expect(loopRange({ start, last }, short)).toEqual({ start: 29, end: 30 });
  const revised = setLoopMark({ start, last }, 'last', {
    frame: 58,
    rate: { numerator: 60, denominator: 1 },
  });
  expect(revised.start).toBeNull();
  expect(loopRange(revised, shown.timeline)).toEqual({ start: 0, end: 30 });
  expect(setLoopMark(revised, 'start', start)).toEqual({ start, last: null });
});

it('preloads only windows before the active range boundary', () => {
  const range = { start: 8, end: 22 };
  expect(nextPlaybackFrame({ end: 12 }, shown.timeline, true, range)).toBe(12);
  expect(
    nextPlaybackFrame({ end: 22 }, shown.timeline, true, range),
  ).toBeNull();
  expect(
    nextPlaybackFrame({ end: 40 }, shown.timeline, true, range),
  ).toBeNull();
  expect(nextPlaybackFrame({ end: 40 }, shown.timeline, false, range)).toBe(40);
});

it('continues at the exclusive window end and wraps only when looping', () => {
  expect(nextPlaybackFrame({ end: 12 }, shown.timeline, false)).toBe(12);
  expect(nextPlaybackFrame({ end: 60 }, shown.timeline, false)).toBeNull();
  expect(nextPlaybackFrame({ end: 60 }, shown.timeline, true)).toBe(0);
});

it('finds displayed edit points and review IDs across tracks without pending items', () => {
  const marker = (frame: number, id: string) => ({
    frame,
    id,
    label: 'private',
  });
  const markers = [marker(40, 'late'), marker(8, 'first'), marker(8, 'second')];
  const clip = {
    id: 'clip:a',
    start: 0,
    end: 8,
    stable: true,
    kind: 'clip',
    label: 'private',
  };
  const track = {
    id: 'camera',
    kind: 'video',
    name: 'private',
    stable: true,
    items: [clip, { ...clip, id: 'clip:b', start: 8, end: 38 }],
  };
  const version = {
    ...shown,
    timeline: {
      ...shown.timeline,
      markers,
      tracks: [
        track,
        {
          ...track,
          id: 'overlay',
          items: [
            {
              ...clip,
              kind: 'transition',
              id: 'transition:t',
              start: 6,
              anchor: 10,
              end: 14,
            },
          ],
        },
      ],
    },
  };
  const model = version.timeline;
  expect(visibleMarkers(markers, 8, 8)).toEqual(markers.slice(1));
  expect(visibleMarkers(markers, 9, 39)).toEqual([]);
  expect(markers[0]?.frame).toBe(40);
  const points = [0, 6, 8, 10, 14, 38, 40, 59];
  points.forEach((frame, i) => {
    expect(adjacentBoundary(model, frame, 1)).toBe(points[i + 1] ?? frame);
    expect(adjacentBoundary(model, frame, -1)).toBe(points[i - 1] ?? frame);
  });
  expect(adjacentBoundary(candidate.timeline, 8, 1)).toBe(59);
  const context = frameContext(version, 8);
  expect(context).toMatchObject({
    frame: 8,
    revision: 'one',
    generation: 1,
    markers: ['first', 'second'],
  });
  expect(context.items.map((item) => item.id)).toEqual([
    'clip:b',
    'transition:t',
  ]);
  expect(JSON.stringify(context)).not.toContain('private');
});

it('distinguishes displayed, cached, queued and playable versions', () => {
  const progress = {
    sessionId: 'test',
    latestBuildGeneration: 2,
    buildStatus: 'succeeded',
    playbackReady: false,
    cache: {
      generation: 2,
      percent: 100,
      ranges: [],
      hits: 1,
      diskHits: 0,
      bytes: 500,
    },
  };
  expect(revisionLabel(snapshot, shown, progress)).toBe(
    'Showing v1 · v2 100% cached',
  );
  const ready = { ...progress, playbackReady: true };
  expect(revisionLabel({ ...snapshot, review: true }, shown, progress)).toBe(
    'Showing v1 · v2 assembling playback',
  );
  expect(revisionLabel(snapshot, candidate, ready)).toBe('Showing v2 · ready');
  expect(
    revisionLabel(snapshot, shown, { ...ready, buildStatus: 'queued' }),
  ).toBe('Showing v1 · Save queued');
  expect(revisionLabel({ ...snapshot, generation: 3 }, shown, ready)).toBe(
    'Showing v1 · v3 checking',
  );
  expect(
    revisionLabel(snapshot, shown, { ...ready, sessionId: 'old' }),
  ).not.toContain('ready');
  expect(
    revisionLabel(
      {
        ...snapshot,
        error: { generation: 2, retryable: true, message: 'failed' },
      },
      shown,
      ready,
    ),
  ).toBe('Showing v1 · v2 failed');
});
