import { defineVideo, placeSequence, type VideoSequence } from '@opencut/sdk';

const canvas = { width: 640, height: 360, frameRate: 30, durationFrames: 120 };
const assets = {
  logo: { kind: 'graphic', renderer: 'svg', path: '../graphics/Mark.svg' },
} as const;
const card: VideoSequence = {
  tracks: [
    {
      id: 'cards',
      type: 'video',
      clips: [
        { id: 'title', at: 0, duration: 48, text: { content: 'Day one' } },
        { id: 'mark', at: 48, asset: 'logo', sourceIn: 12, sourceOut: 60 },
      ],
    },
  ],
  markers: [{ id: 'read', name: 'Read title', frame: 8 }],
};

function placeCard(scope: string, at: number) {
  return placeSequence(card, {
    scope,
    at,
    assets,
    frameRate: canvas.frameRate,
    localFrameRate: 24,
    speed: { numerator: 2, denominator: 1 },
  });
}
const intro = placeCard('intro', 0);
const outro = placeCard('outro', 60);
export default defineVideo({
  canvas,
  assets,
  tracks: [...intro.tracks, ...outro.tracks],
  markers: [...intro.markers, ...outro.markers],
});
