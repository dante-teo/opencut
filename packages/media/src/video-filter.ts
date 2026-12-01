/** Fit the display aspect ratio within the bounds on an even, square-pixel grid. */
export function fitDisplayScale(
  width: number | string,
  height: number | string,
  colorMatrix: string,
): string {
  return (
    `scale=w='max(2,trunc(min(${width},(${height})*dar)/2)*2)':` +
    `h='max(2,trunc(min(${height},(${width})/dar)/2)*2)':` +
    `in_color_matrix=${colorMatrix},setsar=1`
  );
}

/** FFmpeg consumes the same resolved geometry as the browser compositor. */
export function fitVisual(
  geometry: {
    scaledWidth: number;
    scaledHeight: number;
    layerWidth: number;
    layerHeight: number;
    cropX: number;
    cropY: number;
  },
  colorMatrix: string,
): string {
  const { scaledWidth, scaledHeight, layerWidth, layerHeight, cropX, cropY } =
    geometry;
  return (
    `scale=${scaledWidth}:${scaledHeight}:in_color_matrix=${colorMatrix},` +
    (scaledWidth !== layerWidth || scaledHeight !== layerHeight
      ? `crop=${layerWidth}:${layerHeight}:${cropX}:${cropY},`
      : '') +
    'setsar=1'
  );
}

/** Seek by input timestamp and pass preroll through to the sampler. */
export function indexedSeekArgs(seconds: number) {
  return seconds ? ['-ss', seconds.toFixed(6), '-noaccurate_seek'] : [];
}
