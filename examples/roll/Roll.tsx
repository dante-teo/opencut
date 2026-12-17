import { createScene } from 'asdtoon';
import { useGraphicTiming, useGraphicData } from '@opencut/graphics/react';
import { actor, design } from './art';
import { image } from './image';

export default function Roll({ contact }: { contact: number }) {
  const timing = useGraphicTiming();
  const { accent } = useGraphicData('palette') as { accent: string };
  const scene = createScene(design).add(({ time }) =>
    actor(time, contact, accent),
  );
  return (
    <img
      style={{ display: 'block' }}
      alt=""
      {...image(timing, scene, 'roll-')}
    />
  );
}
