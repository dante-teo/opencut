import { execFile } from 'node:child_process';
import { availableParallelism, totalmem } from 'node:os';
import { promisify } from 'node:util';
import { nativeKernels } from './native-kernels.js';

const exec = promisify(execFile);

export function hostRenderResources() {
  const installedBytes = totalmem();
  const parallelism = availableParallelism();
  const appleSilicon =
    process.platform === 'darwin' && process.arch === 'arm64';
  let plan: ReturnType<typeof nativeKernels>['hostRenderResources'] | undefined;
  try {
    plan = nativeKernels().hostRenderResources;
  } catch {
    // Keep system diagnostics available if the engine addon could not load.
  }
  if (plan) return plan(installedBytes, parallelism, appleSilicon);
  const GiB = 1024 ** 3;
  const nativeBudgetBytes = Math.min(
    (appleSilicon ? 8 : 4) * GiB,
    Math.max(GiB / 4, Math.floor(installedBytes / 4)),
  );
  return {
    installedBytes,
    parallelism,
    nativeBudgetBytes,
    recipeWorkers: Math.max(
      1,
      Math.min(
        Math.floor(parallelism / 2),
        Math.floor(nativeBudgetBytes / GiB),
        4,
      ),
    ),
    batchWorkers: Math.max(
      1,
      Math.min(
        Math.ceil(parallelism / 2),
        Math.floor(nativeBudgetBytes / (GiB / 2)),
        4,
      ),
    ),
  };
}

export async function sampleMemoryPressure(signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (process.platform !== 'darwin') return 'unavailable';
  try {
    const { stdout } = await exec(
      '/usr/sbin/sysctl',
      ['-n', 'kern.memorystatus_vm_pressure_level'],
      { timeout: 1000, signal },
    );
    switch (stdout.trim()) {
      case '1':
        return 'normal';
      case '2':
        return 'warning';
      case '4':
        return 'critical';
      default:
        return 'unavailable';
    }
  } catch {
    signal?.throwIfAborted();
    return 'unavailable';
  }
}
