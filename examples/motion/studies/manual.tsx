import { useGraphicRandom } from '@opencut/graphics/react';
import { Poster, Letter, Tile, useShot, indices } from './Art';

// Matched-design control using only the pre-existing graphics API.
function progress(time: number, start: number, end: number, delay = 0) {
  return Math.max(
    0,
    Math.min(1, ((time - start) / (end - start) - delay) / (1 - delay)),
  );
}
const out = (t: number) => 1 - (1 - t) ** 2;
export default function Manual() {
  const { shot, time } = useShot();
  const random = useGraphicRandom();
  return (
    <Poster shot={shot}>
      {shot === 0 &&
        [2, 1, 0].map((layer) => (
          <g key={layer} opacity={layer ? 0.28 : 1}>
            {indices(4).map((i) => {
              const p = out(progress(time - 3 * layer, 0, 26, 0.5 * (i / 3)));
              return (
                <g key={i} transform={`translate(${140 + 120 * i} 180)`}>
                  <g
                    opacity={Math.min(1, p * 3)}
                    transform={`translate(0 ${62 * (1 - p)}) rotate(${-24 * (1 - p)})`}
                  >
                    <Letter i={i} />
                  </g>
                </g>
              );
            })}
          </g>
        ))}
      {shot === 1 &&
        indices(9)
          .sort((a, b) => Math.abs(b - 4) - Math.abs(a - 4))
          .map((i) => {
            const t = progress(time, 4, 32, Math.abs(i - 4) / 16);
            const p = t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) ** 2;
            const a = 320 + (i - 4) * 52,
              b = 151 + Math.abs(i - 4) * 13;
            const dx = 320 + ((i % 3) - 1) * 66 - a,
              dy = 180 + (Math.floor(i / 3) - 1) * 77 - b;
            const arc = -0.14 * 4 * p * (1 - p);
            const x = a + dx * p - dy * arc,
              y = b + dy * p + dx * arc;
            return (
              <g
                key={i}
                transform={`translate(${x} ${y}) rotate(${(i - 4) * 9 * (1 - p)}) scale(1)`}
              >
                <Tile i={i} />
              </g>
            );
          })}
      {shot === 2 && (
        <g transform="translate(320 180)">
          {indices(48).map((i) => {
            const draw = (key: string) => random(`seed:${i}:${key}`);
            const age = progress(time, 4, 40, 0.2 * draw('delay'));
            const p = out(age);
            const angle = (360 * (i + draw('angle'))) / 48;
            const r = 105 * p * (0.55 + 0.45 * draw('distance'));
            const x = Math.cos((angle * Math.PI) / 180) * r;
            const y = Math.sin((angle * Math.PI) / 180) * r + 12 * age ** 2;
            return (
              <path
                key={i}
                transform={`translate(${x} ${y}) rotate(${angle}) scale(${1 - p * 0.85} 1)`}
                opacity={Math.min(1, age * 12) * (1 - age ** 2)}
                stroke={i % 3 ? '#e6ff90' : '#ff8050'}
                strokeWidth="4"
                strokeLinecap="round"
                d="M0 0h16"
              />
            );
          })}
          <circle
            r={
              14 + 8 * (out(progress(time, 0, 8)) - out(progress(time, 8, 22)))
            }
          />
        </g>
      )}
    </Poster>
  );
}
