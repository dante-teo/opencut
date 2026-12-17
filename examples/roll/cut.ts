import type { VideoDefinition } from '@opencut/sdk';

const cues = { impact: 42 }; // timeline frame at 30 fps
export function cut({ impact } = cues): VideoDefinition {
  const at = 12,
    sourceIn = 6,
    frameRate = 30;
  return {
    version: 2,
    canvas: { width: 720, height: 1280, frameRate },
    assets: {
      plate: { kind: 'video', path: 'plate.mp4' },
      roll: {
        kind: 'graphic',
        renderer: 'react',
        path: 'Roll.tsx',
        sampling: 'exact',
        durationFrames: 78,
        width: 720,
        height: 1280,
        resources: { palette: 'palette.json' },
        props: { contact: (impact - at + sourceIn) / frameRate },
      },
      rail: {
        kind: 'graphic',
        renderer: 'react',
        path: 'Rail.tsx',
        durationFrames: 90,
      },
      hit: { kind: 'audio', path: 'hit.wav' },
    },
    tracks: [
      {
        type: 'video',
        clips: [{ asset: 'plate', at: 0, sourceOut: 90, muted: true }],
      },
      { type: 'video', clips: [{ asset: 'rail', at: 0, sourceOut: 90 }] },
      {
        type: 'video',
        clips: [{ asset: 'roll', at, sourceIn, sourceOut: 78 }],
      },
      { type: 'audio', clips: [{ asset: 'hit', at: impact, sourceOut: 6 }] },
    ],
  };
}
