import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  version: 3,
  canvas: { width: 2160, height: 3840, frameRate: 30, durationFrames: 60 },
  assets: {
    plate: { kind: 'video', path: 'footage.mp4' },
    stripe: {
      kind: 'graphic',
      renderer: 'provider',
      path: 'stripe.ts',
      durationFrames: 60,
    },
  },
  tracks: [
    { type: 'video', clips: [{ asset: 'plate', at: 0, sourceOut: 60 }] },
    {
      type: 'video',
      clips: [{ id: 'sweep', asset: 'stripe', at: 0, sourceOut: 60 }],
    },
  ],
});
