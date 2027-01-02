import { defineVideo, videoParams as z } from '@opencut/sdk';
import { durationFrames, fps, shots, sizes } from './shots.ts';

export default defineVideo(
  { source: z.enum(['delivery', 'review']).default('delivery') },
  ({ source }) => ({
    canvas: { ...sizes.delivery, frameRate: fps, durationFrames },
    assets: {
      ...Object.fromEntries(
        shots.map(({ id }) => [
          id,
          { kind: 'video' as const, path: `generated/${source}/${id}.mp4` },
        ]),
      ),
      sync: { kind: 'audio', path: 'generated/sync.wav' },
    },
    tracks: [
      {
        type: 'video',
        clips: shots.map(({ id, start, end }) => ({
          id: 'clip-' + id,
          asset: id,
          at: start,
          sourceIn: 0,
          sourceOut: end - start,
          muted: true,
        })),
      },
      {
        type: 'audio',
        clips: [{ asset: 'sync', at: 0, sourceOut: durationFrames }],
      },
    ],
  }),
);
