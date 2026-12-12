import { defineVideo } from '@opencut/sdk';
export default defineVideo({
  version: 2,
  canvas: { width: 640, height: 360, frameRate: 24, durationFrames: 72 },
  assets: {
    study: {
      kind: 'graphic',
      renderer: 'react',
      path: 'Film.tsx',
      durationFrames: 72,
      animation: { version: 1, seed: 8042 },
    },
  },
  tracks: [
    { type: 'video', clips: [{ asset: 'study', at: 0, sourceOut: 72 }] },
  ],
});
