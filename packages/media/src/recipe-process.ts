import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { cpus, release, version } from 'node:os';
import { MediaError, checkRenderSignal, runMediaTool } from './process.js';
import { runRecipeCodec } from './media-engine.js';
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
  /** @deprecated The native owner now creates an anonymous scene timing pipe. */
  timingPipe?: string;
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
  if (process.platform !== 'darwin' && process.platform !== 'linux')
    throw new MediaError('Bounded recipe processing requires macOS or Linux.');
  const ffmpeg = ffmpegLimits(limits);
  const jobLimits = {
    maxFileBytes: Math.floor(
      Math.min(limits.maxTemporaryBytes, exportFileLimit ?? Infinity),
    ),
    maxResidentBytes: limits.maxNativeBytes,
    timeoutMs: limits.timeoutMs,
  };
  const software = Array.isArray(invocation);
  const { code, killedBy, diagnostics, failure, spawnError } =
    await runRecipeCodec(
      software
        ? {
            ...jobLimits,
            kind: 'softwareRecipe',
            args: [...ffmpeg, ...progress, ...invocation],
          }
        : {
            ...jobLimits,
            kind: 'recipePipeline',
            pipeline: {
              decoder: [...ffmpeg, ...invocation.decoder],
              worker: invocation.worker,
              encoder: [...ffmpeg, ...progress, ...invocation.encoder],
            },
          },
      maxAllocationBytes,
      signal,
      recipeProgress(onTime),
    );
  signal.throwIfAborted();
  if (failure) throw failure;
  if (spawnError)
    throw new MediaError(
      'Cannot launch the OpenCut media engine for a recipe.',
      {
        cause: spawnError,
      },
    );
  if (code === 81) throw new MediaError('Recipe step exceeded its time limit.');
  if (code === 82) throw new MediaError(nativeMemoryLimitMessage);
  if (code === 83) throw new MediaError(diagnostics.split('\n').at(-1));
  if (
    killedBy === 'SIGXFSZ' ||
    /File too large|File ?size limit exceeded|signal: 25\b/i.test(diagnostics)
  )
    throw recipeFileLimit(limits, exportFileLimit);
  if (code !== 0 || (software && diagnostics))
    throw recipeFailure(
      software ? 'FFmpeg recipe step' : invocation.label,
      killedBy ?? code,
      diagnostics,
      maxAllocationBytes,
    );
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
