import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { recipeInputArguments } from './probe.js';
import {
  checkRenderBudget,
  renderToolCommand,
  trackRenderProcess,
  withRenderBudget,
} from './render-budget.js';
import { stemModels, stemWorker, type StemBackend } from './stem-worker.js';

// No subprocess writes media files. Keep one bounded output allocation per pass,
// cap diagnostics independently and wait for close even on abort or pipe failure.
async function pcmPass(
  tool: string,
  args: string[],
  capacity: number,
  signal: AbortSignal,
  input?: Buffer,
) {
  signal.throwIfAborted();
  checkRenderBudget();
  const command = renderToolCommand(tool, args);
  const output = Buffer.allocUnsafe(capacity);
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(command.tool, command.args, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let size = 0;
    let diagnostics = '';
    let failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      child.kill('SIGKILL');
    };
    const cancel = () => stop(new Error('Stem processing cancelled.'));
    const untrack = trackRenderProcess(child.pid, stop);
    child.on('error', (error: NodeJS.ErrnoException) => {
      failure ??=
        error.code === 'ENOENT' || error.code === 'EACCES'
          ? new Error(
              `UNAVAILABLE: Cannot launch the authorized ${input ? 'separator' : 'decoder'}.`,
            )
          : error;
      if (child.pid !== undefined && !child.killed) child.kill('SIGKILL');
    });
    child.stdout.on('error', stop);
    child.stderr.on('error', stop);
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      // An early worker exit can close stdin before the checkpoint diagnostic arrives.
      if (error.code !== 'EPIPE') stop(error);
    });
    child.stderr.on('data', (block: Buffer) => {
      diagnostics = (diagnostics + block.toString('utf8')).slice(-4096);
    });
    child.stdout.on('data', (block: Buffer) => {
      if (failure) return;
      if (block.length > capacity - size) {
        stop(
          new Error(
            input
              ? 'Unexpected inference length.'
              : 'DURATION_LIMIT: Decoded source exceeds the duration or memory allocation.',
          ),
        );
        return;
      }
      block.copy(output, size);
      size += block.length;
    });
    child.once('close', (code) => {
      untrack();
      signal.removeEventListener('abort', cancel);
      if (failure) reject(failure);
      else if (
        input &&
        code !== 0 &&
        /Checkpoint digest mismatch|Invalid model file|Incompatible |FileNotFoundError|ModuleNotFoundError|PackageNotFoundError|PermissionError/.test(
          diagnostics,
        )
      )
        reject(
          new Error(
            `UNAVAILABLE: The pinned separator runtime or model could not be loaded. ${diagnostics}`,
          ),
        );
      else if (code !== 0 || !size || (input && size !== input.length))
        reject(
          new Error(
            `Stem ${input ? 'inference' : 'decode'} failed (${code}). ${diagnostics}`,
          ),
        );
      else resolve(output.subarray(0, size));
    });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    else child.stdin.end(input);
  });
}

export async function inferStem(
  path: string,
  index: number,
  channels: number,
  rate: number,
  duration: number,
  backend: StemBackend,
  memory: number,
  signal: AbortSignal,
) {
  const python =
    backend === 'bandit-v2'
      ? process.env.OPENCUT_DIALOGUE_PYTHON
      : process.env.OPENCUT_AUDIO_PYTHON;
  if (!python || !isAbsolute(python))
    throw new Error('UNAVAILABLE: Missing authorized separator runtime.');
  if (!Number.isFinite(duration) || duration <= 0 || duration > 600)
    throw new Error(
      'DURATION_LIMIT: Expected a known source duration of at most 600 seconds.',
    );
  if (channels !== 1 && channels !== 2)
    throw new Error('UNSUPPORTED_LAYOUT: Choose mono or stereo.');
  // A small rational conversion ratio keeps Torch resampling kernels bounded.
  if (
    ![
      8000, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000,
    ].includes(rate)
  )
    throw new Error('UNSUPPORTED: Unsupported stem sample rate.');
  const stride = channels * 4;
  const capacity =
    Math.min(600 * rate, Math.ceil((duration + 1) * rate)) * stride;
  const reserved = 4 * capacity + 16 * 1024 * 1024;
  if (memory - reserved < 256 * 1024 * 1024)
    throw new Error('BUDGET: Stem buffers exceed the memory budget.');
  const model = stemModels[backend];
  return withRenderBudget(
    { maxNativeBytes: memory - reserved, maxTemporaryBytes: 0 },
    async () => {
      const mix = await pcmPass(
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
        capacity,
        signal,
      );
      const frames = mix.length / stride;
      if (
        !Number.isSafeInteger(frames) ||
        frames < 1 ||
        frames > 600 * rate ||
        Math.abs(frames - duration * rate) > rate
      )
        throw new Error('Unexpected decoded source length.');
      const voice = await pcmPass(
        python,
        [
          '-I',
          '-B',
          '-c',
          stemWorker,
          backend,
          model.sha256,
          model.version,
          String(channels),
          String(frames),
          String(rate),
        ],
        mix.length,
        signal,
        mix,
      );
      checkRenderBudget();
      signal.throwIfAborted();
      return { mix, voice, frames };
    },
  );
}
