import { errorMessage } from '@opencut/shared';
import { inspectNativeExecutable } from './native-executable.js';
import { MediaError } from './media-error.js';
import { nativeKernels } from './native-kernels.js';

const mac = process.platform === 'darwin';
const nativeSampler = new URL('./process-memory', import.meta.url);
const reinstallHint = 'Reinstall OpenCut or rebuild @opencut/media.';

export async function inspectRenderMemory() {
  if (!mac) return { status: 'not-applicable', version: null } as const;
  const helper = await inspectNativeExecutable(nativeSampler);
  if (helper.status !== 'available')
    return {
      ...helper,
      hint: `OpenCut RSS helper: ${helper.status}. ${reinstallHint}`,
    };
  const sampled = await sampleProcessMemory([process.pid], []).catch(() => 0);
  return sampled
    ? helper
    : {
        ...helper,
        status: 'unavailable' as const,
        hint: `OpenCut RSS helper cannot sample memory. ${reinstallHint}`,
      };
}

export async function sampleProcessMemory(
  pids: readonly number[],
  groups: readonly number[],
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const sample = nativeKernels().sampleProcessMemory(pids, groups);
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('RSS sampling timed out.')),
        1000,
      );
    });
    return await Promise.race([sample, deadline]);
  } catch (cause) {
    const message = errorMessage(cause);
    throw new MediaError(`Cannot sample native memory: ${message}`, { cause });
  } finally {
    clearTimeout(timer);
  }
}
