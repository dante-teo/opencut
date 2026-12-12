import { defineVideo } from '@opencut/sdk';
import { shot } from './camera.ts';
const durationFrames = 216;
function axis(key: 'eye' | 'look', i: 0 | 1 | 2) {
  return {
    keys: Array.from({ length: durationFrames }, (_, at) => ({
      at,
      value: shot(at / 24)[key][i],
    })).filter(({ at }) => at % 2 === 0 || [53, 101, 149, 215].includes(at)),
  };
}
export default defineVideo({
  version: 3,
  name: 'FOUNDRY',
  canvas: {
    width: 1920,
    height: 1080,
    frameRate: 24,
    durationFrames,
    backgroundColor: '#05090c',
  },
  assets: {
    machine: {
      kind: 'graphic',
      renderer: 'three',
      path: './foundry.glb',
      durationFrames,
      scene: {
        version: 1,
        camera: {
          position: [axis('eye', 0), axis('eye', 1), axis('eye', 2)],
          target: [axis('look', 0), axis('look', 1), axis('look', 2)],
          fov: 42,
        },
        lights: [
          { type: 'ambient', color: '#93acbb', intensity: 0.88 },
          {
            type: 'directional',
            color: '#ffdfb8',
            intensity: 3.4,
            position: [-5, 7, 4],
          },
          {
            type: 'directional',
            color: '#76dfff',
            intensity: 3.65,
            position: [5, -3, 1.4],
          },
          {
            type: 'directional',
            color: '#ff8744',
            intensity: 4.4,
            position: [-5, -2, -2],
          },
        ],
        model: { animation: { name: 'engage', outOfRange: 'hold' } },
      },
    },
  },
  tracks: [
    {
      id: 'assembly',
      type: 'video',
      clips: [
        { id: 'power-up', asset: 'machine', at: 0, sourceOut: durationFrames },
      ],
    },
  ],
});
