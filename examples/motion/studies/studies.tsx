import { useGraphicRandom } from '@opencut/graphics/react';
import { typeWave, reflow, burst, pulse } from '@opencut/graphics/recipes';
import { Poster, Letter, Tile, useShot } from './Art';

export default function Studies() {
  const { shot, time } = useShot();
  const random = useGraphicRandom();
  return (
    <Poster shot={shot}>
      {shot === 0 &&
        [2, 1, 0].map((layer) => (
          <g key={layer} opacity={layer ? 0.28 : 1}>
            {typeWave(time - 3 * layer, 4, {
              start: 0,
              end: 26,
              rise: 62,
              twist: -24,
            }).map(({ i, ...pose }) => (
              <g key={i} transform={`translate(${140 + 120 * i} 180)`}>
                <g {...pose}>
                  <Letter i={i} />
                </g>
              </g>
            ))}
          </g>
        ))}
      {shot === 1 &&
        reflow(time, 9, {
          start: 4,
          end: 32,
          order: 'center',
          arc: -0.14,
          from: (i) => ({
            x: 320 + (i - 4) * 52,
            y: 151 + Math.abs(i - 4) * 13,
            angle: (i - 4) * 9,
          }),
          to: (i) => ({
            x: 320 + ((i % 3) - 1) * 66,
            y: 180 + (Math.floor(i / 3) - 1) * 77,
          }),
        })
          .sort((a, b) => Math.abs(b.i - 4) - Math.abs(a.i - 4))
          .map(({ i, transform }) => (
            <g key={i} transform={transform}>
              <Tile i={i} />
            </g>
          ))}
      {shot === 2 && (
        <g transform="translate(320 180)">
          {burst(time, 48, {
            random,
            id: 'seed',
            start: 4,
            end: 40,
            radius: 105,
            gravity: 12,
          }).map(({ i, transform, opacity }) => (
            <path
              key={i}
              transform={transform}
              opacity={opacity}
              stroke={i % 3 ? '#e6ff90' : '#ff8050'}
              strokeWidth="4"
              strokeLinecap="round"
              d="M0 0h16"
            />
          ))}
          <circle r={14 + 8 * pulse(time, 0, 8, 22)} />
        </g>
      )}
    </Poster>
  );
}
