import { defineVideo } from '@opencut/sdk';
export default defineVideo({
  version: 2,
  canvas: { width: 960, height: 540, frameRate: 24, durationFrames: 120 },
  assets: {
    study: {
      kind: 'graphic',
      renderer: 'react',
      path: 'Garden.tsx',
      durationFrames: 120,
      animation: { version: 1, seed: 8042 },
    },
  },
  tracks: [
    { type: 'video', clips: [{ asset: 'study', at: 0, sourceOut: 120 }] },
  ],
});
