/// <reference lib="es2024.promise" />
import { afterEach, expect, it, vi } from 'vitest';
import { installFrameAdapter } from './frame-adapter.ts';
const doubles = vi.hoisted(() => ({ unmount: vi.fn() }));
vi.mock('react-dom/client', () => ({
  createRoot: () => ({ render: vi.fn(), unmount: doubles.unmount }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const frame = {
  props: {},
  timing: {
    frame: 1,
    seconds: 1 / 30,
    frameRate: { numerator: 30, denominator: 1 },
    durationFrames: 10,
    width: 16,
    height: 16,
  },
};
function host() {
  const element = { replaceChildren: vi.fn(), querySelectorAll: () => [] };
  vi.stubGlobal('window', { requestAnimationFrame: vi.fn() });
  vi.stubGlobal('document', {
    getElementById: () => element,
    fonts: [],
    images: [],
  });
  return element;
}
it('rejects failed image readiness without publishing a frame, then remounts and cleans up', async () => {
  host();
  const decode = Promise.withResolvers<void>();
  vi.stubGlobal('document', {
    ...document,
    images: [{ decode: () => decode.promise }],
  });
  const { installGraphic } = await import('./browser.ts');
  installGraphic(() => null);
  const pending = window.renderOpenCutGraphic(frame, 1);
  decode.reject(Error('decode failed'));
  await expect(pending).rejects.toThrow('decode failed');
  document.images[0]!.decode = async () => {};
  expect(await window.renderOpenCutGraphic(frame, 2)).toBe(2);
  await window.disposeOpenCutGraphic!();
  expect(doubles.unmount).toHaveBeenCalledTimes(2);
});
it('rejects out-of-order completions and aborts an in-flight seek on disposal', async () => {
  const element = host();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    last = Promise.withResolvers<void>();
  const dispose = vi.fn();
  installFrameAdapter(() => ({
    dispose,
    seek: vi
      .fn()
      .mockImplementationOnce(() => {
        entered.resolve();
        return release.promise;
      })
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        (_: unknown, signal: AbortSignal) =>
          new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve());
            last.resolve();
          }),
      ),
  }));
  const old = window.renderOpenCutGraphic(frame, 1);
  await entered.promise;
  expect(await window.renderOpenCutGraphic(frame, 2)).toBe(2);
  release.resolve();
  await expect(old).rejects.toThrow(/Stale/);
  const aborted = expect(
    window.renderOpenCutGraphic(frame, 3),
  ).rejects.toMatchObject({ name: 'AbortError' });
  await last.promise;
  await window.disposeOpenCutGraphic!();
  await aborted;
  expect(dispose).toHaveBeenCalledOnce();
  expect(element.replaceChildren).toHaveBeenCalledOnce();
});
