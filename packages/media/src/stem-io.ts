import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { recipeInputArguments } from './probe.js';
import {
  checkRenderBudget,
  renderToolCommand,
  trackRenderProcess,
} from './render-budget.js';
import { stemWorker } from './stem-worker.js';
import { separatorPath } from './separator-store.js';
import type { PinnedSeparator, SeparationDevice } from './separation.js';
import type { StemJob } from './stem-assets.js';
import { runMediaTool } from './process.js';

function runtime(id: string) {
  const python =
    id === 'bandit-v2'
      ? process.env.OPENCUT_DIALOGUE_PYTHON
      : process.env.OPENCUT_AUDIO_PYTHON;
  if (!python || !isAbsolute(python))
    throw new Error('UNAVAILABLE: Missing authorized separator runtime.');
  return python;
}

export async function probeSeparator(
  model: PinnedSeparator,
  signal: AbortSignal,
) {
  const data = await runMediaTool(
    runtime('torchscript'),
    [
      '-I',
      '-B',
      '-c',
      stemWorker,
      model.id,
      model.sha256,
      model.version,
      '2',
      '1',
      '8000',
      'probe',
      separatorPath(model.id),
      ...model.roles,
    ],
    1024,
    30000,
    {
      signal,
      onDiagnostics: (data) => {
        for (const line of data.trim().split(/\r?\n/)) {
          if (
            line &&
            line.trim() !==
              "OMP: Warning #179: Function Can't set size of /tmp file failed:"
          )
            throw new Error('UNAVAILABLE: Unexpected separator diagnostic.');
        }
      },
    },
  );
  return (['mps', 'cuda', 'cpu'] as SeparationDevice[]).filter((device) =>
    data.toString().trim().split(/\s+/).includes(device),
  );
}

export class AcceleratorError extends Error {}

function launch(tool: string, args: string[], signal: AbortSignal) {
  checkRenderBudget();
  signal.throwIfAborted();
  const command = renderToolCommand(tool, args);
  const child = spawn(command.tool, command.args, {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let failure: Error | undefined;
  const stop = (error: Error) => {
    failure ??= error;
    child.kill('SIGKILL');
  };
  const cancel = () => stop(new Error('Stem processing cancelled.'));
  const untrack = trackRenderProcess(child.pid, stop);
  signal.addEventListener('abort', cancel, { once: true });
  child.on('error', () =>
    stop(new Error('UNAVAILABLE: Cannot launch authorized stem process.')),
  );
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') stop(error);
  });
  child.stderr.on('error', stop);
  child.stdout.on('error', stop);
  let diagnostics = '';
  child.stderr.on('data', (data: Buffer) => {
    diagnostics = (diagnostics + data.toString()).slice(-4096);
  });
  const done = new Promise<void>((resolve) => {
    child.once('close', (code) => {
      signal.removeEventListener('abort', cancel);
      untrack();
      if (
        code !== 0 &&
        /MPS|CUDA|[Mm]ps backend|not implemented for '(mps|cuda)'/.test(
          diagnostics,
        )
      )
        failure ??= new AcceleratorError(
          'UNAVAILABLE: Incompatible accelerator.',
        );
      if (code !== 0)
        failure ??= new Error(
          /digest mismatch|Incompatible|NotFoundError|Invalid model file/.test(
            diagnostics,
          )
            ? 'UNAVAILABLE: Incompatible worker or checkpoint.'
            : 'INFERENCE_FAILED: Stem process failed.',
        );
      resolve();
    });
  });
  return {
    child,
    async finish() {
      await done;
      signal.throwIfAborted();
      if (failure) throw failure;
    },
    async dispose() {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      await done;
    },
  };
}

export async function* decodeStem(job: Readonly<StemJob>) {
  const { path, index, rate, channels, signal } = job;
  const decoder = launch(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-v',
      'error',
      '-xerror',
      ...recipeInputArguments(),
      '-threads',
      '1',
      '-filter_threads',
      '1',
      '-i',
      path,
      '-map',
      `0:${index}`,
      '-vn',
      '-sn',
      '-dn',
      '-threads',
      '1',
      '-af',
      `asetpts=PTS-STARTPTS,aresample=${rate}:async=1:min_hard_comp=0:first_pts=0`,
      '-c:a',
      'pcm_f32le',
      '-ar',
      String(rate),
      '-ac',
      String(channels),
      '-f',
      'f32le',
      'pipe:1',
    ],
    signal,
  );
  try {
    decoder.child.stdin.end();
    for await (const data of decoder.child.stdout) yield data as Buffer;
    await decoder.finish();
  } finally {
    await decoder.dispose();
  }
}

export function openStemWorker(
  job: Readonly<StemJob>,
  model: PinnedSeparator,
  frames: number,
) {
  const { channels, rate, signal } = job;
  const worker = launch(
    runtime(model.id),
    [
      '-I',
      '-B',
      '-c',
      stemWorker,
      model.id,
      model.sha256,
      model.version,
      String(channels),
      String(frames),
      String(rate),
      job.device ?? 'cpu',
      separatorPath(model.id),
      ...model.roles,
    ],
    signal,
  );
  const { stdin, stdout } = worker.child;
  const reader = stdout[Symbol.asyncIterator]();
  const size = frames * channels * 4;
  const count =
    model.id === 'bandit-v2' || model.id === 'htdemucs'
      ? 1
      : model.roles.length;
  return {
    async infer(input: Buffer) {
      signal.throwIfAborted();
      stdin.write(input);
      const result = Buffer.allocUnsafeSlow(size * count);
      let offset = 0;
      while (offset < result.length) {
        const part = await reader.next();
        if (part.done) {
          stdin.end();
          await worker.finish();
          throw new Error('INFERENCE_FAILED: Truncated stem response.');
        }
        const data = part.value as Buffer;
        if (data.length > result.length - offset)
          throw new Error('INFERENCE_FAILED: Excess stem response.');
        offset += data.copy(result, offset);
      }
      return Array.from({ length: count }, (_, i) =>
        result.subarray(size * i, size * (i + 1)),
      );
    },
    async finish() {
      stdin.end();
      if (!(await reader.next()).done)
        throw new Error('INFERENCE_FAILED: Trailing stem response.');
      await worker.finish();
    },
    dispose: worker.dispose,
  };
}
