import type { ReactNode } from 'react';
import { useGraphicTiming } from '@opencut/graphics/react';

export function useShot() {
  const { frame } = useGraphicTiming();
  return { shot: Math.floor(frame / 48), time: frame % 48 };
}
export function Poster({
  shot,
  children,
}: {
  shot: number;
  children: ReactNode;
}) {
  const paper = ['#251038', '#ff633d', '#092e32'][shot];
  const ink = ['#ffcefb', '#260f34', '#e6ff90'][shot];
  return (
    <svg width="100%" height="100%" viewBox="0 0 640 360" fill={ink}>
      <rect width="640" height="360" fill={paper} />
      <g fontFamily="monospace" fontSize="13" letterSpacing="2">
        <text x="32" y="38">
          FORM / 0{shot + 1}
        </text>
        <text x="608" y="38" textAnchor="end">
          KINETIC STUDIES
        </text>
        <path stroke={ink} d="M32 54H608 M32 306H608" />
        <text x="32" y="333">
          {
            [
              'VOICE     +     REPLY',
              'FAN     /     INDEX',
              'SEED     *     BLOOM',
            ][shot]
          }
        </text>
      </g>
      {children}
    </svg>
  );
}
export function Letter({ i }: { i: number }) {
  return (
    <text
      fontFamily="Arial, sans-serif"
      fontWeight="900"
      fontSize="160"
      textAnchor="middle"
      y="56"
      fill={i === 3 ? '#ff7549' : undefined}
    >
      {'ECHO'[i]}
    </text>
  );
}
export function Tile({ i }: { i: number }) {
  return (
    <g>
      <rect x="-26" y="-34" width="52" height="68" rx="5" />
      <circle r="14" fill={i === 4 ? '#fff1b8' : '#ff633d'} />
      <path d="M-17 25H17" stroke="#fff1b8" />
    </g>
  );
}
export const indices = (count: number) =>
  Array.from({ length: count }, (_, i) => i);
