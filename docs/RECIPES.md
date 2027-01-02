# Sample a movement

![Simple treatment on the left and recipe treatment on the right](../examples/motion/studies/pair.gif)

[Editable shots](../examples/motion/studies/studies.tsx) · [Artwork](../examples/motion/studies/Art.tsx) · [Definition](../examples/motion/studies/studies.sequence.ts)

[Render the examples](../examples/motion/README.md#render-the-readme-animations) or use the component below in a [React graphic](GRAPHICS.md#author-a-component). Set the asset path to the component file and give it at least 33 frames to reach frame 32. This example uses `useGraphicRandom()`, so add `animation: { version: 1, seed: 8042 }` to the asset. The seed and emitter ID keep the sparks in the same places when you seek back.

## Time a single impact

The circle grows until frame 6. The sparks start there and fade by frame 32. The recipes return values for the requested frame, so you can jump straight to the impact without running earlier frames.

Use `const t = useGraphicFrame()` for the source frame number or `const { frame } = useGraphicTiming()` for the frame from the timing object. Destructuring the number can leave an animation frozen even when export succeeds. Compare two frames where you expect visible movement.

```tsx
import { useGraphicFrame, useGraphicRandom } from '@opencut/graphics/react';
import { burst, pulse } from '@opencut/graphics/recipes';

export default function Impact() {
  const t = useGraphicFrame();
  const random = useGraphicRandom();
  const sparks = burst(t, 24, {
    id: 'contact',
    random,
    start: 6,
    end: 32,
    radius: 110,
    origin: -150,
    sweep: 120,
    gravity: 24,
  });
  return (
    <svg viewBox="0 0 640 360" width="100%" height="100%" fill="#ff704a">
      <g transform="translate(320 180)">
        {sparks.map(({ i, transform, opacity }) => (
          <rect
            key={i}
            transform={transform}
            opacity={opacity}
            width="14"
            height="3"
          />
        ))}
        <circle r={18 + 6 * pulse(t, 0, 6, 19)} />
      </g>
    </svg>
  );
}
```

## Bloom

![Bloom from button press to flower](../examples/motion/studies/bloom.gif)

[Definition](../examples/motion/studies/garden.sequence.ts) · [Source](../examples/motion/studies/Garden.tsx)

`spring(t, 13, 47)` gives a playful overshoot and lands exactly at 1. Pass `'snappy'` as the fourth argument for a tighter response. Apply it to displacement or scale. Use clamped progress for alpha and measured values.

## Kinetic studies

Each shot lasts 48 frames. [Art.tsx](../examples/motion/studies/Art.tsx) selects the shot with `Math.floor(frame / 48)` and resets its local clock with `t = frame % 48`. For example, frame 70 samples the cards at local frame 22.

- **Voice, frames 0–47.** `typeWave(t, 4, { start: 0, end: 26, rise: 62, twist: -24 })` returns one local SVG transform and opacity per unit. Place each inside its own translated group. Sample at `t - 3` behind the original with low opacity for an echo. Leave room for that delay. Try a negative rise for a falling curtain, or `reverse: true` to lead from the other end. Pass shaped words or lines when individual letters would break the writing system.
- **Index, frames 48–95.** `reflow(t, 9, { start: 4, end: 32, from, to, order: 'center', arc: -0.14 })` takes two functions of index returning `{x, y, angle?, scale?}`. Keep index tied to identity even when sorting for paint. A signed arc of 0.25 bends a quarter of the travel distance perpendicular to the route. Set it to zero for straight travel. Use one pose on a parent group for a pan and zoom. Rotate and scale around local zero.
- **Seed burst, frames 96–143.** `burst` distributes marks across a sweep in degrees clockwise from the positive x axis. Gravity is the downward displacement at the end. Supply a distinct stable ID per emitter. Change the marks to match the subject, such as flecks of ink or short stitches.

## Timing and limits

`cueProgress(t, { start, end, easing: 'ease-in-out' })` clamps to 0–1. Choose linear, ease-in, ease-out or ease-in-out. `pulse(t, start, peak, end)` returns to zero. Times increase strictly. Use one unit consistently. The array recipes accept 1–256 items and `spread` from 0 up to but excluding 1. Larger spread delays later starts while preserving the end. The limit applies per call. Keep layers and repeat counts small.

To extend the set, add a pure function of time, stable inputs and bounded count. Include an editable shot, a preview and tests for the beginning, a crossing, the end and shuffled sampling. Keep styling out of the timing function.
