import type { FrameProvider, FrameRequest } from '@opencut/shared';
import type { GraphicFrameAdapter } from './frame-adapter.js';

export async function requestPixels(
  provider: FrameProvider,
  request: FrameRequest,
) {
  const { width, height, signal } = request;
  signal.throwIfAborted();
  const result = await provider(request);
  signal.throwIfAborted();
  const size = width * height * 4;
  if (
    result?.format !== 'rgba8' ||
    result.alpha !== 'straight' ||
    !(
      result.data instanceof Uint8Array ||
      result.data instanceof Uint8ClampedArray
    ) ||
    result.data.length !== size
  )
    throw new Error(
      `Frame provider must return ${size} straight-alpha rgba8 bytes (${width}×${height}).`,
    );
  return new Uint8ClampedArray(result.data);
}

export function providerAdapter(provider: FrameProvider): GraphicFrameAdapter {
  return ({ host, resources }) => {
    if (typeof provider !== 'function')
      throw new Error('Default export must be a frame provider function.');
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display:block;width:100%;height:100%';
    host.replaceChildren(canvas);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Frame provider requires a 2D canvas.');
    return {
      async seek({ timing, props, raster }, signal) {
        const {
          exactSourceTime,
          width: logicalWidth,
          height: logicalHeight,
          frame,
          frameRate,
          durationFrames,
        } = timing;
        if (!exactSourceTime || !raster)
          throw new Error('Missing provider raster or exact source time.');
        const { width, height } = raster;
        const pixels = await requestPixels(provider, {
          frame,
          frameRate,
          durationFrames,
          sourceTime: exactSourceTime,
          logicalWidth,
          logicalHeight,
          width,
          height,
          props,
          resources,
          signal,
          format: 'rgba8',
          alpha: 'straight',
        });
        signal.throwIfAborted();
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        context.putImageData(new ImageData(pixels, width, height), 0, 0);
      },
      dispose() {
        canvas.remove();
      },
    };
  };
}
