import { expect, it, vi } from 'vitest';
import type { FrameProvider, FrameRequest } from '@opencut/shared';
import stripe from '../../../examples/provider/stripe.js';
import { providerAdapter, requestPixels } from './provider.js';

function request(
  frame: number,
  signal = new AbortController().signal,
): FrameRequest {
  return {
    frame,
    sourceTime: { numerator: frame, denominator: 30 },
    frameRate: { numerator: 30, denominator: 1 },
    durationFrames: 60,
    logicalWidth: 20,
    logicalHeight: 4,
    width: 10,
    height: 2,
    resources: {},
    props: {},
    signal,
    format: 'rgba8',
    alpha: 'straight',
  };
}

it('seeks without history and preserves straight alpha over a blue plate', async () => {
  const pixels = await requestPixels(stripe, request(15));
  expect(await requestPixels(stripe, request(3))).not.toEqual(pixels);
  expect(await requestPixels(stripe, request(15))).toEqual(pixels);
  const overBlue = (x: number) =>
    [0, 0, 255].map((bg, c) =>
      Math.round(bg + ((pixels[x * 4 + c]! - bg) * pixels[x * 4 + 3]!) / 255),
    );
  expect(overBlue(0)).toEqual([0, 0, 255]);
  expect(overBlue(5)).toEqual([160, 60, 95]);
});

it.each([
  { format: 'bgra8' },
  { alpha: 'premultiplied' },
  { data: new Uint8Array(79) },
  { data: new Float32Array(80) },
])('rejects invalid frames %#', async (change) => {
  const invalid = () => ({
    format: 'rgba8',
    alpha: 'straight',
    data: new Uint8Array(80),
    ...change,
  });
  await expect(
    requestPixels(invalid as FrameProvider, request(0)),
  ).rejects.toThrow(/80 straight-alpha rgba8/);
});

it('does not return a late completion after cancellation', async () => {
  const controller = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const result = requestPixels(
    async (input) => {
      await gate;
      return stripe(request(input.frame));
    },
    request(1, controller.signal),
  );
  controller.abort();
  release();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
});

it('paints only the requested raster and disposes the canvas', async () => {
  const putImageData = vi.fn(),
    remove = vi.fn();
  const canvas = { style: {}, getContext: () => ({ putImageData }), remove };
  vi.stubGlobal('document', { createElement: () => canvas });
  vi.stubGlobal(
    'ImageData',
    class {
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number,
      ) {}
    },
  );
  try {
    const input = request(15);
    const provider = vi.fn(stripe);
    const frame = {
      props: {},
      raster: { width: 10, height: 2 },
      timing: {
        width: 20,
        height: 4,
        frame: 15,
        frameRate: input.frameRate,
        seconds: 0.5,
        durationFrames: 60,
        exactSourceTime: input.sourceTime,
      },
    };
    const session = await providerAdapter(provider)({
      host: { replaceChildren: vi.fn() } as unknown as HTMLElement,
      resources: {},
      frame,
      signal: input.signal,
    });
    await session.seek(frame, input.signal);
    expect(provider).toHaveBeenCalledWith(input);
    expect(putImageData).toHaveBeenCalledWith(
      expect.objectContaining({
        width: 10,
        height: 2,
        data: await requestPixels(stripe, input),
      }),
      0,
      0,
    );
    await session.dispose();
    expect(remove).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('waits for aborted provider cleanup before disposing the surface', async () => {
  const { installFrameAdapter } = await import('./frame-adapter.js');
  const order: string[] = [];
  const remove = vi.fn(() => order.push('disposed'));
  vi.stubGlobal('window', {});
  vi.stubGlobal('document', {
    getElementById: () => ({ replaceChildren: vi.fn() }),
    createElement: () => ({ style: {}, getContext: () => ({}), remove }),
  });
  let started!: () => void, release!: () => void, cleaning!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const cleanup = new Promise<void>((resolve) => {
    cleaning = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    installFrameAdapter(
      providerAdapter(async ({ signal }) => {
        try {
          started();
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          );
          throw signal.reason;
        } finally {
          cleaning();
          await gate;
          order.push('cleaned');
        }
      }),
    );
    const seek = window.renderOpenCutGraphic(
      {
        props: {},
        raster: { width: 10, height: 2 },
        timing: {
          width: 20,
          height: 4,
          frame: 0,
          frameRate: request(0).frameRate,
          seconds: 0,
          durationFrames: 60,
          exactSourceTime: request(0).sourceTime,
        },
      },
      1,
    );
    const aborted = expect(seek).rejects.toMatchObject({ name: 'AbortError' });
    await entered;
    const disposed = window.disposeOpenCutGraphic!();
    await cleanup;
    expect(remove).not.toHaveBeenCalled();
    release();
    await Promise.all([disposed, aborted]);
    expect(order).toEqual(['cleaned', 'disposed']);
    expect(remove).toHaveBeenCalledOnce();
  } finally {
    release();
    vi.unstubAllGlobals();
  }
});
