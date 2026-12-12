import {
  buildSpeechEdit,
  createTiming,
  defineVideo,
  videoParams,
  type Transcript,
  type VideoDefinition,
} from '@opencut/sdk';

// Synthetic alignment for the test footage. In production import a reviewed sidecar.
function take(revised: boolean): Transcript {
  return {
    version: 1,
    backend: 'external',
    source: {
      path: 'video-long.mp4',
      fingerprint: { bytes: 1, sha256: '0'.repeat(64) },
    },
    interval: { start: 0, end: 5 },
    segments: [
      {
        id: 'demo',
        language: 'en',
        review: [],
        start: 0,
        end: 5,
        ...(revised
          ? {
              text: 'Now, watch the pour.',
              words: [
                { from: 0, to: 3, start: 0.1, end: 0.4 },
                { from: 5, to: 10, start: 1, end: 1.6 },
                { from: 11, to: 14, start: 2.25, end: 2.5 },
                { from: 15, to: 19, start: 2.75, end: 3.75 },
              ],
            }
          : {
              text: 'watch the pour.',
              words: [
                { from: 0, to: 5, start: 0.5, end: 0.8 },
                { from: 6, to: 9, start: 1, end: 1.2 },
                { from: 10, to: 14, start: 1.25, end: 2 },
              ],
            }),
      },
    ],
  };
}

const media = '../../tests/fixtures/generated';
const frameRate = 24;

export function coffee(revised: boolean, label: string): VideoDefinition {
  const cut = buildSpeechEdit({ camera: take(revised) }, [
    {
      id: 'demo',
      asset: 'camera',
      segment: 'demo',
      phrase: 'watch the pour',
      before: 0,
      after: 0,
    },
  ]);
  const timing = createTiming({ frameRate, cues: cut.cues });
  const reveal = timing.speech('cue-demo', { phrase: 'pour' });
  const detail = timing.during(reveal, { snap: true });
  return {
    name: 'Coffee demo',
    canvas: { width: 320, height: 180, frameRate },
    assets: {
      camera: { kind: 'video', path: `${media}/video-long.mp4` },
      macro: { kind: 'video', path: `${media}/video-medium.mp4` },
      tick: { kind: 'audio', path: `${media}/audio-tone.wav` },
    },
    tracks: [
      { type: 'video', id: 'host', clips: cut.clips },
      {
        type: 'video',
        id: 'detail',
        clips: [
          { id: 'pour', asset: 'macro', muted: true, ...detail.media(12) },
        ],
      },
      {
        type: 'text',
        id: 'labels',
        clips: [
          {
            id: 'badge',
            text: { content: label, fontSize: 18 },
            ...detail.still,
          },
        ],
      },
      {
        type: 'audio',
        id: 'accents',
        clips: [
          {
            id: 'hit',
            asset: 'tick',
            at: reveal.start,
            sourceOut: 4,
            volume: 0.2,
          },
        ],
      },
    ],
    transitions: [{ id: 'enter', kind: 'fade-in', clipId: 'pour', frames: 4 }],
    subtitles: {
      style: { fontSize: 16 },
      cues: [{ id: 'keyword', ...reveal }],
    },
    markers: [
      { id: 'check', name: 'Check pour', frame: timing.frame(reveal.start) },
    ],
  };
}

export default defineVideo(
  {
    revised: videoParams.boolean().default(false),
    label: videoParams.string().min(1).default('Slow pour'),
  },
  ({ revised, label }) => coffee(revised, label),
);
