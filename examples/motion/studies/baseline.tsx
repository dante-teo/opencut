import { graphicProgress, useGraphicRandom } from '@opencut/graphics/react';
import { Poster, Letter, Tile, useShot, indices } from './Art';

export default function Baseline() {
  const { shot, time } = useShot();
  const random = useGraphicRandom();
  return (
    <Poster shot={shot}>
      {shot === 0 &&
        indices(4).map((i) => {
          const p = graphicProgress(time, i * 4, 16 + i * 4);
          return (
            <g
              key={i}
              opacity={p}
              transform={`translate(${140 + 120 * i} ${180 + 62 * (1 - p)})`}
            >
              <Letter i={i} />
            </g>
          );
        })}
      {shot === 1 &&
        indices(9).map((i) => {
          const p = graphicProgress(time, 4, 32);
          const x = 320 + (i - 4) * 52 * (1 - p) + ((i % 3) - 1) * 66 * p;
          const y = 151 + Math.abs(i - 4) * 13;
          return (
            <g
              key={i}
              transform={`translate(${x} ${y + (180 + (Math.floor(i / 3) - 1) * 77 - y) * p}) rotate(${(i - 4) * 9 * (1 - p)})`}
            >
              <Tile i={i} />
            </g>
          );
        })}
      {shot === 2 && (
        <g transform="translate(320 180)">
          {indices(48).map((i) => {
            const angle = random('angle' + i) * 360;
            const delay = random('delay' + i) * 6;
            const p = graphicProgress(time, 4 + delay, 34 + delay);
            const r = 12 + p * (45 + random('radius' + i) * 60);
            return (
              <circle
                key={i}
                transform={`rotate(${angle})`}
                cx={r}
                r={3}
                opacity={1 - p}
              />
            );
          })}
          <circle
            r={
              14 +
              8 * graphicProgress(time, 0, 8) -
              8 * graphicProgress(time, 8, 22)
            }
          />
        </g>
      )}
    </Poster>
  );
}
