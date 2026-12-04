import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectNativeExecutable } from './native-executable.js';
import { MediaError } from './process.js';
import { nativeKernels } from './native-kernels.js';

type ProcessSelection =
  { pids: readonly number[]; groups?: readonly number[] } | { group: number };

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
  const sampled = await new Promise<boolean>((resolve) => {
    sampleProcessMemory({ pids: [process.pid] }, (error, bytes) =>
      resolve(!error && bytes > 0),
    );
  });
  return sampled
    ? helper
    : {
        ...helper,
        status: 'unavailable' as const,
        hint: `OpenCut RSS helper cannot sample memory. ${reinstallHint}`,
      };
}

export function sampleProcessMemory(
  selection: ProcessSelection,
  result: (failure: MediaError | null, bytes: number) => void,
) {
  const fail = (
    cause: unknown,
    message = cause instanceof Error ? cause.message : String(cause),
  ) =>
    result(
      new MediaError(`Cannot sample native memory: ${message}`, { cause }),
      0,
    );
  try {
    if (process.platform === 'linux') {
      const [pids, groups] =
        'group' in selection
          ? [[], [selection.group]]
          : [selection.pids, selection.groups ?? []];
      const sample = nativeKernels().sampleProcessMemory(pids, groups);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('RSS sampling timed out.')),
          1000,
        );
      });
      void Promise.race([sample, deadline])
        .finally(() => clearTimeout(timer))
        .then((bytes) => result(null, bytes), fail);
      return;
    }
    execFile(
      fileURLToPath(nativeSampler),
      'group' in selection
        ? ['group', String(selection.group)]
        : ['pids', ...selection.pids.map(String)],
      { timeout: 1000, maxBuffer: 1024 },
      (error, stdout, stderr) => {
        const diagnostic = stderr.trim();
        if (error || diagnostic) {
          if (error?.code === 'ENOENT')
            fail(error, `OpenCut RSS helper is missing. ${reinstallHint}`);
          else fail(error ?? diagnostic, diagnostic || undefined);
          return;
        }
        let bytes: number;
        try {
          bytes = integer(stdout.trim());
          if (!Number.isSafeInteger(bytes))
            throw new Error('Invalid RSS total.');
        } catch (cause) {
          fail(cause);
          return;
        }
        result(null, bytes);
      },
    );
  } catch (cause) {
    fail(cause);
  }
}

function integer(value: string) {
  if (!/^\d+$/.test(value)) throw new Error('Invalid RSS sample.');
  return Number(value);
}
