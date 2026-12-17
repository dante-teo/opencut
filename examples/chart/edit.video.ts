import { defineVideo } from '@opencut/sdk';
export default defineVideo({
  version: 2,
  canvas: { width: 720, height: 1280, frameRate: 30 },
  assets: {
    chart: {
      kind: 'graphic',
      renderer: 'react',
      sampling: 'exact',
      path: 'Chart.tsx',
      durationFrames: 90,
      props: { amplitude: 140 },
    },
  },
  tracks: [
    { type: 'video', clips: [{ asset: 'chart', at: 0, sourceOut: 90 }] },
  ],
});
