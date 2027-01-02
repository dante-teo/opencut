import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  name: 'The first cut',
  canvas: {
    width: 540,
    height: 960,
    frameRate: 24,
    durationFrames: 192,
    backgroundColor: '#0B1222',
  },
  assets: {
    camera: { kind: 'video', path: 'source.mp4' },
  },
  tracks: [
    {
      id: 'footage',
      type: 'video',
      clips: [
        {
          id: 'first-take',
          asset: 'camera',
          at: 0,
          sourceIn: 24,
          sourceOut: 120,
          visual: { fit: 'cover' },
        },
        {
          id: 'second-take',
          asset: 'camera',
          at: 96,
          sourceIn: 144,
          sourceOut: 240,
          visual: { fit: 'cover' },
        },
      ],
    },
  ],
  subtitles: {
    style: { fontSize: 33 },
    cues: [
      {
        id: 'first-line',
        start: { numerator: 1, denominator: 8 },
        end: { numerator: 11, denominator: 4 },
        text: 'Start with the original footage.',
      },
      {
        id: 'second-line',
        start: { numerator: 33, denominator: 8 },
        end: { numerator: 29, denominator: 4 },
        text: 'Save the edit and export your short.',
      },
    ],
  },
});
