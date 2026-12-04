import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { cpus, release, version } from 'node:os';
import { MediaError, checkRenderSignal, runMediaTool } from './process.js';
import { runSoftwareRecipeCodec } from './media-engine.js';
import { sampleProcessMemory } from './process-memory.js';
import { renderDiskBudgetError, renderFileLimit } from './render-budget.js';

export interface RecipeProcessLimits {
  maxTemporaryBytes: number;
  maxNativeBytes: number;
  maxBufferedFrames: number;
  maxPixels: number;
  timeoutMs: number;
}

const progress = ['-progress', 'pipe:1', '-stats_period', '0.25'];
const nativeMemoryLimitMessage =
  'Recipe step exceeded its native memory limit.';
const failedPacketAllocation =
  /^(?:\[[^\]\r\n]+\][ \t]+)*Failed to allocate packet of size (\d+)\r?$/gm;

type NativeRecipePipeline = {
  label: string;
  timingPipe: string;
  decoder: string[];
  worker: { executable: string; args: string[] };
  encoder: string[];
};

function ffmpegLimits(limits: RecipeProcessLimits) {
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-xerror',
    '-filter_threads',
    '1',
    '-filter_complex_threads',
    '1',
    '-filter_buffered_frames',
    String(limits.maxBufferedFrames),
    '-threads',
    '1',
    '-max_pixels',
    String(limits.maxPixels),
  ];
}

function recipeProgress(onTime: (seconds: number) => void) {
  let pending = '';
  return (chunk: Buffer) => {
    const lines = (pending + chunk.toString('utf8')).split('\n');
    pending = lines.pop()!.slice(-1024);
    for (const line of lines) {
      const time = /^out_time_us=(\d+)/.exec(line);
      if (time) onTime(Number(time[1]) / 1_000_000);
    }
  };
}

function recipeFileLimit(
  limits: RecipeProcessLimits,
  exportFileLimit: number | undefined,
) {
  return exportFileLimit !== undefined &&
    exportFileLimit <= limits.maxTemporaryBytes
    ? renderDiskBudgetError('processing a media recipe')
    : new MediaError('Recipe step exceeded its temporary file limit.');
}

function recipeFailure(
  label: string,
  status: number | string | null,
  diagnostic: string,
  maxAllocationBytes: number,
) {
  const error = new MediaError(
    `${label} failed: ${diagnostic.trim() || status}`,
  );
  // FFmpeg's allocation cap can reject a packet before the RSS sampler sees
  // an overage. Classify only requests above the actual cap.
  const refusedAllocation =
    typeof status === 'number' &&
    status !== 0 &&
    [...diagnostic.matchAll(failedPacketAllocation)].some(
      ([, size]) => Number(size) > maxAllocationBytes,
    );
  return refusedAllocation
    ? new MediaError(nativeMemoryLimitMessage, { cause: error })
    : error;
}

export async function runRecipeProcess(
  invocation: string[] | NativeRecipePipeline,
  limits: RecipeProcessLimits,
  signal: AbortSignal,
  onTime: (seconds: number) => void,
) {
  checkRenderSignal(signal);
  const exportFileLimit = renderFileLimit();
  const maxAllocationBytes = Math.min(limits.maxNativeBytes, 2_147_483_647);
  const onChunk = recipeProgress(onTime);
  if (Array.isArray(invocation)) {
    if (process.platform !== 'darwin' && process.platform !== 'linux')
      throw new MediaError(
        'Bounded recipe processing requires macOS or Linux.',
      );
    const { code, killedBy, diagnostics, failure, spawnError } =
      await runSoftwareRecipeCodec(
        {
          kind: 'softwareRecipe',
          args: [...ffmpegLimits(limits), ...progress, ...invocation],
          maxFileBytes: Math.floor(
            Math.min(limits.maxTemporaryBytes, exportFileLimit ?? Infinity),
          ),
          maxResidentBytes: limits.maxNativeBytes,
          timeoutMs: limits.timeoutMs,
        },
        maxAllocationBytes,
        signal,
        onChunk,
      );
    signal.throwIfAborted();
    if (failure) throw failure;
    if (spawnError)
      throw new MediaError(
        'Cannot launch the OpenCut media engine for a recipe.',
        { cause: spawnError },
      );
    if (code === 81)
      throw new MediaError('Recipe step exceeded its time limit.');
    if (code === 82) throw new MediaError(nativeMemoryLimitMessage);
    if (code === 83) throw new MediaError(diagnostics.split('\n').at(-1));
    if (
      killedBy === 'SIGXFSZ' ||
      /File too large|File ?size limit exceeded|signal: 25\b/i.test(diagnostics)
    )
      throw recipeFileLimit(limits, exportFileLimit);
    if (code !== 0 || diagnostics)
      throw recipeFailure(
        'FFmpeg recipe step',
        killedBy ?? code,
        diagnostics,
        maxAllocationBytes,
      );
    return;
  }

  const { timingPipe, decoder, worker, encoder, label } = invocation;
  const ffmpeg = [
    '-max_alloc',
    String(maxAllocationBytes),
    ...ffmpegLimits(limits),
  ];
  const decode = [...ffmpeg, ...decoder];
  // Pair the raw stream with one timing record per frame. The shell opens
  // the metadata pipe before exec so a decoder startup failure closes it.
  const command = `
      set -o pipefail
      fifo=$1
      worker=$2
      nativeCount=$3
      decodeCount=$4
      shift 4
      native=("\${@:1:nativeCount}")
      shift "$nativeCount"
      decode=("\${@:1:decodeCount}")
      shift "$decodeCount"
      mkfifo "$fifo" || exit 1
      trap 'rm -f "$fifo"' EXIT
      ffmpeg "\${decode[@]}" </dev/null 3>"$fifo" |
        OS_ACTIVITY_MODE=disable "$worker" "\${native[@]}" 3<"$fifo" |
        ffmpeg "$@" 3<&-
    `;
  const args = [
    timingPipe,
    worker.executable,
    String(worker.args.length),
    String(decode.length),
    ...worker.args,
    ...decode,
    ...ffmpeg,
    ...progress,
    ...encoder,
  ];
  // The caller holds stdin open. EOF kills the group even after a caller SIGKILL.
  const launch = `
    ulimit -f "$1" || exit 125
    shift
    exec 3<&0
    ( IFS= read -r _ <&3; kill -KILL "-$$" ) >/dev/null 2>&1 &
    ${command}
  `;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      '/bin/bash',
      [
        '-c',
        launch,
        'opencut-recipe',
        String(Math.floor(limits.maxTemporaryBytes / 1024)),
        ...args,
      ],
      { detached: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let diagnostic = '';
    let failure: unknown;
    let killTimer: NodeJS.Timeout | undefined;
    let sampling = false;
    let closed = false;
    const kill = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch (error) {
        if (!(
          error instanceof Error &&
          'code' in error &&
          error.code === 'ESRCH'
        ))
          failure ??= error;
      }
    };
    const stop = (cause: unknown) => {
      failure ??= cause;
      if (closed || killTimer) return;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 500);
    };
    const cancel = () => stop(signal.reason);
    const timeout = setTimeout(
      () => stop(new MediaError('Recipe step exceeded its time limit.')),
      limits.timeoutMs,
    );
    const monitor = setInterval(() => {
      if (sampling || failure || child.pid === undefined) return;
      sampling = true;
      sampleProcessMemory({ group: child.pid }, (error, bytes) => {
        sampling = false;
        if (closed) return;
        if (error) stop(error);
        else if (bytes > limits.maxNativeBytes)
          stop(new MediaError(nativeMemoryLimitMessage));
      });
    }, 50);
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure) return;
      try {
        onChunk(chunk);
      } catch (cause) {
        stop(
          new MediaError('OpenCut recipe progress handler failed.', { cause }),
        );
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      diagnostic = (diagnostic + chunk.toString('utf8')).slice(-8192);
    });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') stop(error);
    });
    child.once('exit', () => child.stdin.destroy());
    child.on('error', (error) => {
      failure ??= error;
    });
    child.on('close', (code, sig) => {
      closed = true;
      clearTimeout(timeout);
      clearInterval(monitor);
      if (killTimer) kill('SIGKILL');
      clearTimeout(killTimer);
      signal.removeEventListener('abort', cancel);
      if (failure) reject(failure);
      else if (
        sig === 'SIGXFSZ' ||
        /File too large|File ?size limit exceeded/i.test(diagnostic)
      )
        reject(recipeFileLimit(limits, exportFileLimit));
      else if (code !== 0)
        reject(
          recipeFailure(label, sig ?? code, diagnostic, maxAllocationBytes),
        );
      else resolve();
    });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

export async function nativeRecipeFingerprint(
  worker: string,
  backendVersion: string,
  effect: string,
  signal: AbortSignal,
) {
  const bytes = await readFile(worker, { signal }).catch((cause: unknown) => {
    signal.throwIfAborted();
    throw new MediaError(
      `The VideoToolbox ${effect} worker is missing. Build @opencut/media with a macOS 26+ SDK.`,
      { cause },
    );
  });
  return [
    backendVersion,
    cpus()[0]?.model ?? process.arch,
    release(),
    version(),
    createHash('sha256').update(bytes).digest('hex'),
  ];
}

export async function recipeBackendVersion(signal: AbortSignal) {
  const versions = await Promise.all([
    runMediaTool('ffmpeg', ['-version'], undefined, undefined, { signal }),
    runMediaTool('ffprobe', ['-version'], undefined, undefined, { signal }),
  ]);
  return versions.join('\0');
}
