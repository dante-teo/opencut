type Size = { width: number; height: number };
type Clock = Size & {
  seconds: number;
  exactSourceTime?: { numerator: number; denominator: number } | undefined;
};
export function image(
  { width, height, seconds, exactSourceTime: t }: Clock,
  scene: { renderSVG(time: number, size: Size, prefix: string): string },
  prefix: string,
) {
  const svg = scene.renderSVG(
    t ? t.numerator / t.denominator : seconds,
    { width, height },
    prefix,
  );
  return {
    width,
    height,
    src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
  };
}
