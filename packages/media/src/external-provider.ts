import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { FrameRequest } from '@opencut/shared';
import { assertSourceIdentity } from './source-integrity.js';
import { trackRenderProcess } from './render-budget.js';

export interface ExternalBundle {
  renderer: 'external';
  key: string;
  directory: string;
  runtime: string;
  inputs: [string, string][];
  path: string;
  resources: Record<string, string>;
}

type ExternalRequest = Pick<
  FrameRequest,
  | 'frame'
  | 'frameRate'
  | 'logicalWidth'
  | 'logicalHeight'
  | 'width'
  | 'height'
  | 'props'
> & {
  sourceTime: FrameRequest['sourceTime'] | undefined;
  durationFrames: number | undefined;
};

const maxProviders = 4;

function verifyInputs(bundle: ExternalBundle) {
  for (const [file, identity] of bundle.inputs)
    assertSourceIdentity(file, identity, 'external frame');
}

export function openExternalProviders() {
  const providers = new Map<string, ReturnType<typeof startExternalProvider>>();
  return {
    async frame(
      bundle: ExternalBundle,
      request: ExternalRequest,
      signal?: AbortSignal,
    ) {
      verifyInputs(bundle);
      let provider = providers.get(bundle.key);
      if (!provider) {
        if (providers.size >= maxProviders) {
          const [key, oldest] = providers.entries().next().value!;
          providers.delete(key);
          await oldest.close();
        }
        provider = startExternalProvider(bundle);
        providers.set(bundle.key, provider);
      }
      const bytes = await provider.frame(request, signal);
      verifyInputs(bundle);
      return bytes;
    },
    async close() {
      await Promise.all(
        [...providers.values()].map((worker) => worker.close()),
      );
    },
  };
}

export function startExternalProvider(bundle: ExternalBundle) {
  if (
    !isAbsolute(bundle.runtime) ||
    bundle.runtime !== process.env.OPENCUT_FRAME_RUNTIME
  )
    throw new Error(
      'Set OPENCUT_FRAME_RUNTIME to an absolute interpreter path only for trusted external graphics.',
    );
  const child = spawn(bundle.runtime, [bundle.path], {
    cwd: bundle.directory,
    detached: true,
  });
  let stopping = false;
  function killGroup() {
    if (stopping || child.pid === undefined) return;
    stopping = true;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ESRCH')
        child.kill('SIGKILL');
    }
  }
  child.once('exit', killGroup);
  let diagnostics = '';
  let failure: Error | undefined;
  let pending:
    | {
        bytes: Buffer;
        offset: number;
        resolve: (bytes: Buffer) => void;
        reject: (error: Error) => void;
      }
    | undefined;
  function stop(error: Error) {
    failure ??= error;
    pending?.reject(failure);
    pending = undefined;
    killGroup();
  }
  const untrack = trackRenderProcess(child.pid, stop, true);
  const closed = new Promise<void>((resolve) => {
    child.once('close', (code, signal) => {
      untrack();
      stop(
        new Error(
          `External renderer exited (${signal ?? code}) after ${pending?.offset ?? 0} bytes. ${diagnostics.trim()}`,
        ),
      );
      resolve();
    });
  });
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  child.stderr.on('error', stop);
  child.stderr.on('data', (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString()).slice(-4096);
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (!pending || pending.offset + chunk.length > pending.bytes.length) {
      stop(new Error('Unexpected extra bytes from external renderer.'));
      return;
    }
    pending.offset += chunk.copy(pending.bytes, pending.offset);
    if (pending.offset === pending.bytes.length) {
      pending.resolve(pending.bytes);
      pending = undefined;
    }
  });
  return {
    async frame(
      request: { width: number; height: number; [key: string]: unknown },
      signal?: AbortSignal,
    ) {
      signal?.throwIfAborted();
      if (failure) throw failure;
      if (pending) throw new Error('Concurrent external frame request.');
      const line =
        JSON.stringify({
          ...request,
          resources: bundle.resources,
          format: 'rgba8',
          alpha: 'straight',
          version: 1,
        }) + '\n';
      const abort = () => stop(new Error('External renderer cancelled.'));
      signal?.addEventListener('abort', abort, { once: true });
      const timeout = setTimeout(
        () =>
          stop(
            new Error(
              'External renderer timed out after 30 seconds. ' +
                diagnostics.trim(),
            ),
          ),
        30000,
      );
      try {
        return await new Promise<Buffer>((resolve, reject) => {
          pending = {
            bytes: Buffer.allocUnsafe(request.width * request.height * 4),
            offset: 0,
            resolve,
            reject,
          };
          child.stdin.write(line);
        });
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
      }
    },
    close() {
      stop(new Error('External renderer closed.'));
      return closed;
    },
  };
}
