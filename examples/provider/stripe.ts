import type { FrameProvider } from '@opencut/sdk';

// A translucent orange stripe sweeps across the footage once per second.
const stripe: FrameProvider = ({
  width,
  height,
  sourceTime,
  format,
  alpha,
  signal,
}) => {
  const data = new Uint8Array(width * height * 4);
  const left = Math.floor(
    width *
      ((sourceTime.numerator % sourceTime.denominator) /
        sourceTime.denominator),
  );
  const right = Math.min(width, left + Math.ceil(width / 10));
  for (let y = 0; y < height; y++) {
    signal.throwIfAborted();
    for (let x = left; x < right; x++)
      data.set([255, 96, 0, 160], 4 * (y * width + x));
  }
  return { data, format, alpha };
};
export default stripe;
