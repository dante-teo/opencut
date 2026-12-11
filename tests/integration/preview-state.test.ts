import { expect, it } from 'vitest';
import {
  preferredVersion,
  previewState,
  nextPlaybackFrame,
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
it('continues at the exclusive window end and wraps only when looping', () => {
  expect(nextPlaybackFrame({ end: 12 }, shown.timeline, false)).toBe(12);
  expect(nextPlaybackFrame({ end: 60 }, shown.timeline, false)).toBeNull();
  expect(nextPlaybackFrame({ end: 60 }, shown.timeline, true)).toBe(0);
});
