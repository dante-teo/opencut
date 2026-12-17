import { line, curveMonotoneX } from 'd3-shape';
import { useGraphicTiming } from '@opencut/graphics/react';

export default function Chart({ amplitude }: { amplitude: number }) {
  const { width, height, seconds, exactSourceTime: t } = useGraphicTiming();
  const time = t ? t.numerator / t.denominator : seconds;
  const points = Array.from({ length: 17 }, (_, i): [number, number] => [
    40 + 40 * i,
    640 - amplitude * Math.sin(i * 0.6 - time * 4),
  ]);
  const path = line().curve(curveMonotoneX)(points);
  return (
    <svg width={width} height={height} viewBox="0 0 720 1280">
      <path stroke="#899" strokeWidth={3} fill="none" d="M40 440V840H680" />
      <path d={path ?? ''} stroke="#2bdcca" strokeWidth={12} fill="none" />
    </svg>
  );
}
