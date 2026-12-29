import { defineVideo } from '@opencut/sdk';

export default defineVideo({
  version: 3,
  canvas: { width: 1080, height: 1920, frameRate: 60, durationFrames: 60 },
  assets: {
    portrait: {
      kind: 'graphic',
      renderer: 'external',
      path: 'sweep.py',
      durationFrames: 60,
      resources: { palette: 'palette.json' },
      props: { speed: 1 },
    },
  },
  tracks: [
    { type: 'video', clips: [{ asset: 'portrait', at: 0, sourceOut: 60 }] },
  ],
});
