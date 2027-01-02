import { AsyncLocalStorage } from 'node:async_hooks';
import type { openReactGraphics } from '@opencut/graphics/renderer';
import type { openMetalWorker } from './metal-picture.js';

function idleWorker<T extends { close(): Promise<void> }>() {
  let closed = false;
  let idle: T | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function take() {
    clearTimeout(expiry);
    const worker = idle;
    idle = undefined;
    return worker;
  }
  async function expire() {
    await take()?.close();
  }
  function release(worker: T) {
    if (closed || idle) return false;
    idle = worker;
    expiry = setTimeout(() => void expire().catch(() => {}), 5000);
    return true;
  }
  return {
    take,
    release,
    close() {
      closed = true;
      return expire();
    },
  };
}

type MetalWorker = ReturnType<typeof openMetalWorker>;
type Workers = {
  browser: ReturnType<typeof idleWorker<ReturnType<typeof openReactGraphics>>>;
  metal: ReturnType<typeof idleWorker<MetalWorker>>;
};
const current = new AsyncLocalStorage<Workers>();
export const currentPreviewWorkers = (): Workers | undefined =>
  current.getStore();

export function previewWorkers(warm: MetalWorker | undefined) {
  const workers: Workers = { browser: idleWorker(), metal: idleWorker() };
  if (warm) workers.metal.release(warm);
  return {
    run: <T>(task: () => Promise<T>) => current.run(workers, task),
    async close() {
      await Promise.all([workers.browser.close(), workers.metal.close()]);
    },
  };
}
