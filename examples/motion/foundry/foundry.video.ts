import { defineVideo } from '@opencut/sdk';
import { finish } from './finish.ts';
const durationFrames = 216;
export default defineVideo({
  version: 3,
  name: 'FOUNDRY / Cold start',
  canvas: { width: 1920, height: 1080, frameRate: 24, durationFrames },
  assets: {
    plate: { kind: 'video', path: './plate.mp4' },
    sound: { kind: 'audio', path: './foundry.wav' },
    grade: {
      kind: 'graphic',
      renderer: 'three',
      durationFrames,
      mediaFrames: { machine: { asset: 'plate' } },
      scene: {
        version: 1,
        camera: { position: [0, 0, 5], target: [0, 0, 0] },
        lights: [{ type: 'ambient', color: '#ffffff', intensity: 1 }],
        shader: { input: 'machine', fragment: finish },
      },
    },
  },
  tracks: [
    {
      id: 'picture',
      type: 'video',
      clips: [
        { id: 'cold-start', asset: 'grade', at: 0, sourceOut: durationFrames },
      ],
    },
    {
      id: 'mix',
      type: 'audio',
      clips: [
        { id: 'hydraulics', asset: 'sound', at: 0, sourceOut: durationFrames },
      ],
    },
  ],
});
