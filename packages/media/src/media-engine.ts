import type { MediaToolControl } from './process.js';
import type { AudioPacketComparison } from './export-verification.js';
import type { DialogueProfile } from './dialogue-analysis.js';
import type { EncodedPacket } from './revision-media.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { endianness } from 'node:os';
import { fileURLToPath } from 'node:url';
import manifest from '../package.json' with { type: 'json' };
import { inspectNativeExecutable } from './native-executable.js';
import {
  videoToolboxDiagnostics,
  checkRenderSignal,
  MediaError,
  onlyMissingChapterDiagnostic,
} from './process.js';
import {
  renderAllocationLimit,
  renderFileLimit,
  renderDiskBudgetError,
  trackRenderProcess,
} from './render-budget.js';

const protocol = 10;
const executable = new URL('../dist/opencut-media-engine', import.meta.url);
const reinstall = 'Reinstall OpenCut or rebuild @opencut/media with Cargo.';
const maxAudioBytes = 64 * 1024 * 1024;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

type EmbeddedFrameRequest = {
  path: string;
  stream: number;
  originMicros: number;
  timeBaseNumerator: number;
  timeBaseDenominator: number;
  sampleNumerator: string;
  sampleDenominator: string;
  scaleFilter: string;
};

type EmbeddedFrameWindow = {
  endTick: bigint;
  frames: { tick: bigint; png: Buffer }[];
  bytes: number;
};

type FrameTilesRequest = {
  path: string;
  stream: number;
  frames: readonly number[];
  directory: string;
  width: number;
  height: number;
  offset: number;
};

type PictureTrimRequest = {
  path: string;
  stream: number;
  coveringTick: number;
  endTick: number;
  seekFromMicros: number | null;
  probeEndMicros: number;
  inputArguments: string[];
};

export interface RecipePipeline {
  decoder: string[];
  worker: { executable: string; args: string[] };
  encoder: string[];
}

type GraphicAudioOptions = {
  window: number;
  hop: number;
  waveform: number;
  bins: number;
};

type RecipeJob = {
  maxFileBytes: number;
  maxResidentBytes: number;
  timeoutMs: number;
} & (
  | { kind: 'softwareRecipe'; args: string[] }
  | { kind: 'recipePipeline'; pipeline: RecipePipeline }
);

type SuperResolutionAudit = {
  source: string;
  candidate: string;
  cuts: string;
  graph: string;
  sourceStream: number;
  sourceWidth: number;
  sourceHeight: number;
  width: number;
  height: number;
  frames: number;
  timeScale: number;
  frameTicks: number;
  videoOffsetTicks: number;
  inputArgs: string[];
};

type Job =
  | { kind: 'auditSuperResolution'; audit: SuperResolutionAudit }
  | ({
      kind: 'graphicAudio';
      path: string;
      samples: number;
    } & GraphicAudioOptions)
  | {
      kind: 'compareAudioPackets';
      approved: string;
      delivered: string;
      includeTiming: boolean;
    }
  | { kind: 'dialogueProfile'; path: string }
  | {
      kind: 'renderReviewAudio';
      inputs: string[];
      filter: string;
      path: string;
      delaySamples: number;
      samples: number;
    }
  | { kind: 'frameIndex'; path: string; stream: number }
  | { kind: 'frameTiles'; request: FrameTilesRequest }
  | { kind: 'pictureTrim'; request: PictureTrimRequest }
  | {
      kind: 'picturePackets';
      path: string;
      timeBase: string;
      details: boolean;
      accessCodec?: string;
    }
  | {
      kind: 'pictureCodec';
      args: string[];
      input: boolean;
      maxFileBytes?: number;
    }
  | RecipeJob
  | { kind: 'embeddedFrames'; request: EmbeddedFrameRequest }
  | { kind: 'renderPicture' }
  | { kind: 'verifyPictureRange'; path: string; start: number; end: number }
  | { kind: 'countVideo'; path: string };

class ResponseLimitError extends MediaError {}

export async function inspectMediaEngine() {
  const helper = await inspectNativeExecutable(executable, protocol);
  return helper.status === 'available'
    ? helper
    : {
        ...helper,
        hint: `OpenCut media engine: ${helper.status}. ${reinstall}`,
      };
}

function jobArguments(job: Job, maxAllocationBytes = renderAllocationLimit()) {
  return [
    '--job',
    JSON.stringify({
      protocol,
      release: manifest.version,
      maxAllocationBytes,
      job,
    }),
  ];
}

/** Keep the owner pipe open until close and reap the whole group after a worker failure. */
function superviseNativeJob(
  child: ChildProcess,
  owner: NonNullable<ChildProcess['stdio'][number]>,
  signal: AbortSignal | undefined,
  diagnosticLimit: number,
) {
  let closed = false;
  let stopping = false;
  let failure: Error | undefined;
  let spawnError: Error | undefined;
  let diagnostics = '';
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  function killGroup() {
    if (closed || child.pid === undefined) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') {
        failure ??= new MediaError('Cannot stop the native media job.', {
          cause,
        });
        child.kill('SIGKILL');
      }
    }
  }
  function stop(error?: Error) {
    failure ??= error;
    if (closed || child.pid === undefined || stopping) return;
    stopping = true;
    // Let the Rust owner reap its codec before taking the group down.
    owner.destroy();
    watchdog = setTimeout(killGroup, 1000);
    watchdog.unref();
  }
  const cancel = () => stop();
  const untrack = trackRenderProcess(child.pid, stop, true);
  child.on('error', (error) => {
    spawnError ??= error;
  });
  child.once('exit', (code) => {
    if (code !== 0 && child.pid !== undefined) {
      // A crashing worker can leave a codec holding its pipes.
      stopping = true;
      killGroup();
    }
  });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
    diagnostics = (diagnostics + chunk).slice(-diagnosticLimit);
  });
  owner.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') stop(error);
  });
  const done = new Promise<{
    code: number | null;
    killedBy: NodeJS.Signals | null;
    diagnostics: string;
    failure: Error | undefined;
    spawnError: Error | undefined;
  }>((resolve) => {
    child.once('close', (code, killedBy) => {
      closed = true;
      clearTimeout(watchdog);
      untrack();
      owner.destroy();
      signal?.removeEventListener('abort', cancel);
      resolve({
        code,
        killedBy,
        diagnostics: diagnostics.trim(),
        failure,
        spawnError,
      });
    });
  });
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  return {
    stop,
    done,
    get stopping() {
      return stopping;
    },
  };
}

type NativeJob = ReturnType<typeof superviseNativeJob>;

function waitForJob(
  worker: NativeJob,
  timeoutMs: number,
  message: string,
  progress?: NodeJS.ReadableStream,
) {
  const timer = setTimeout(
    () => worker.stop(new MediaError(message)),
    timeoutMs,
  );
  // A picture encode can be longer than the stall timeout.
  const refresh = () => timer.refresh();
  progress?.on('data', refresh);
  return worker.done.finally(() => {
    progress?.off('data', refresh);
    clearTimeout(timer);
  });
}

function observeOutput(
  child: ChildProcess,
  worker: NativeJob,
  signal: AbortSignal | undefined,
  message: string,
  consume: (chunk: Buffer) => void,
) {
  child.stdout!.on('data', (chunk: Buffer) => {
    if (worker.stopping || signal?.aborted) return;
    try {
      consume(chunk);
    } catch (cause) {
      worker.stop(new MediaError(message, { cause }));
    }
  });
}

function exceededFileLimit(
  killedBy: NodeJS.Signals | null,
  diagnostics: string,
) {
  return (
    killedBy === 'SIGXFSZ' ||
    /SIGXFSZ|File too large|signal: 25/i.test(diagnostics)
  );
}

export function startPictureCodec(
  args: string[],
  signal: AbortSignal,
  decode: boolean,
  progress?: (chunk: Buffer) => void,
) {
  checkRenderSignal(signal);
  const maxFileBytes = decode ? undefined : renderFileLimit();
  const { child, worker } = startOwnedCodec(
    {
      kind: 'pictureCodec',
      args,
      input: !decode,
      ...(maxFileBytes !== undefined && { maxFileBytes }),
    },
    signal,
    progress,
  );
  const closed = worker.done.then(
    ({ code, killedBy, diagnostics, failure, spawnError }) => {
      if (exceededFileLimit(killedBy, diagnostics))
        throw renderDiskBudgetError('encoding a picture layer');
      if (failure) throw failure;
      const error = spawnError;
      if (code !== 0 || error)
        throw new MediaError(
          `FFmpeg transform ${decode ? 'decode' : 'encode'} failed: ${diagnostics || error?.message || code}`,
        );
    },
  );
  return { child, closed };
}

function startOwnedCodec(
  job: Extract<Job, { kind: 'pictureCodec' }> | RecipeJob,
  signal: AbortSignal,
  progress?: (chunk: Buffer) => void,
  maxAllocationBytes?: number,
) {
  const recipe = job.kind !== 'pictureCodec';
  const input = job.kind === 'pictureCodec' && job.input;
  // Raw picture input can finish independently of the owner pipe.
  const child = spawn(
    fileURLToPath(executable),
    jobArguments(job, maxAllocationBytes),
    {
      detached: true,
      stdio: [
        input ? 'pipe' : 'ignore',
        !input || progress ? 'pipe' : 'ignore',
        'pipe',
        'pipe',
      ],
      windowsHide: true,
    },
  );
  const worker = superviseNativeJob(
    child,
    child.stdio[3]!,
    signal,
    recipe ? 8192 : 16384,
  );
  if (progress)
    observeOutput(
      child,
      worker,
      signal,
      recipe
        ? 'OpenCut recipe progress handler failed.'
        : 'OpenCut transform progress handler failed.',
      progress,
    );
  return { child, worker };
}

export async function runRecipeCodec(
  job: RecipeJob,
  maxAllocationBytes: number,
  signal: AbortSignal,
  progress: (chunk: Buffer) => void,
) {
  checkRenderSignal(signal);
  const { worker } = startOwnedCodec(job, signal, progress, maxAllocationBytes);
  // The native deadline owns codec cleanup. Keep a watchdog for a hung owner.
  return waitForJob(
    worker,
    job.timeoutMs + 1000,
    'Recipe step exceeded its time limit.',
  );
}

async function runMediaJob(
  job: Job,
  stage: string,
  maxBytes: number,
  signal?: AbortSignal,
  destination?: Buffer,
  timeoutMs = 600_000,
  controls?: Pick<MediaToolControl, 'onStdout' | 'videoToolboxEncoder'> & {
    picturePlan?: Buffer;
  },
): Promise<Buffer> {
  checkRenderSignal(signal);
  const child = spawn(fileURLToPath(executable), jobArguments(job), {
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const worker = superviseNativeJob(child, child.stdin, signal, 8192);
  if (controls?.picturePlan && !worker.stopping) {
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32LE(controls.picturePlan.length);
    child.stdin.write(length);
    child.stdin.write(controls.picturePlan);
  }
  const completion = waitForJob(
    worker,
    timeoutMs,
    `OpenCut media engine timed out while ${stage}.`,
    job.kind === 'renderPicture' ? child.stdout : undefined,
  );
  let received = 0;
  const chunks: Buffer[] = [];
  observeOutput(
    child,
    worker,
    signal,
    `OpenCut progress handler failed while ${stage}.`,
    (chunk) => {
      if (received + chunk.length > maxBytes) {
        worker.stop(
          new ResponseLimitError(
            `OpenCut media engine exceeded its response limit while ${stage}.`,
          ),
        );
        return;
      }
      controls?.onStdout?.(chunk);
      if (destination) chunk.copy(destination, received);
      else chunks.push(chunk);
      received += chunk.length;
    },
  );
  const { code, killedBy, diagnostics, failure, spawnError } = await completion;
  checkRenderSignal(signal);
  if (failure) throw failure;
  if (spawnError)
    throw new MediaError(
      `Cannot run the OpenCut media engine while ${stage}. ${reinstall}`,
      { cause: spawnError },
    );
  const details = controls?.videoToolboxEncoder
    ? videoToolboxDiagnostics(diagnostics)
    : diagnostics;
  if (code !== 0 && exceededFileLimit(killedBy, details))
    throw renderDiskBudgetError(stage);
  if (code !== 0 || (details && !onlyMissingChapterDiagnostic(details)))
    throw new MediaError(
      `OpenCut media engine failed while ${stage}: ${details || killedBy || `exit status ${code}`}`,
    );
  return destination
    ? destination.subarray(0, received)
    : Buffer.concat(chunks, received);
}

async function runJsonJob<T>(
  job: Job,
  label: string,
  maxBytes: number,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<T> {
  const result = await runMediaJob(
    job,
    label,
    maxBytes,
    signal,
    undefined,
    timeoutMs,
  );
  return JSON.parse(result.toString('utf8')) as T;
}

export async function auditSuperResolution(
  audit: SuperResolutionAudit,
  signal: AbortSignal,
  timeoutMs: number,
) {
  const { fallbackShots } = await runJsonJob<{ fallbackShots: number }>(
    { kind: 'auditSuperResolution', audit },
    'checking super-resolution texture',
    1024,
    signal,
    timeoutMs,
  );
  if (!Number.isSafeInteger(fallbackShots) || fallbackShots < 0)
    throw new MediaError('Invalid super-resolution texture report.');
  return fallbackShots;
}

export async function analyzeGraphicAudio(
  path: string,
  samples: number,
  { window, hop, waveform, bins }: GraphicAudioOptions,
  signal?: AbortSignal,
) {
  const count = Math.ceil(samples / hop) + 1;
  const length = count * (1 + waveform + bins);
  if (length * 4 > maxAudioBytes)
    throw new MediaError(
      'Audio analysis exceeds 64 MiB. Increase hop or reduce output features.',
    );
  // An owned, aligned buffer binds the response to this one analysis. A failed
  // job never returns a partial view or makes it available to the cache.
  const output = Buffer.allocUnsafeSlow(4 + length * 4);
  const result = await runMediaJob(
    { kind: 'graphicAudio', path, samples, window, hop, waveform, bins },
    `analyzing graphics audio '${path}'`,
    output.length,
    signal,
    output,
  );
  if (result.length !== output.length || result.readUInt32LE() !== count)
    throw new MediaError(
      'OpenCut media engine returned an incomplete audio analysis.',
    );
  if (endianness() === 'BE') result.subarray(4).swap32();
  const features = new Float32Array(
    result.buffer,
    result.byteOffset + 4,
    length,
  );
  return { count, features };
}

export async function indexDecodedVideo(
  path: string,
  stream: number,
  signal?: AbortSignal,
) {
  const result = await runMediaJob(
    { kind: 'frameIndex', path, stream },
    `indexing decoded MP4 frames in '${path}'`,
    32 * 1024 * 1024,
    signal,
  );
  if (result.length < 32 || (result.length - 8) % 24 !== 0)
    throw new MediaError(
      'OpenCut media engine returned an incomplete frame index.',
    );
  const firstPts = Number(result.readBigInt64LE());
  function optionalTick(offset: number) {
    const value = result.readBigInt64LE(offset);
    return value === -(1n << 63n) ? undefined : Number(value);
  }
  const ticks: number[] = [];
  const frameClock: {
    pts: number | undefined;
    duration: number | undefined;
  }[] = [];
  for (let offset = 8; offset < result.length; offset += 24) {
    frameClock.push({
      pts: optionalTick(offset),
      duration: optionalTick(offset + 8),
    });
    ticks.push(Number(result.readBigInt64LE(offset + 16)));
  }
  return { firstPts, ticks, frameClock };
}

export async function extractFrameTiles(
  request: FrameTilesRequest,
  signal?: AbortSignal,
) {
  await runMediaJob(
    { kind: 'frameTiles', request },
    `decoding selected MP4 frames in '${request.path}'`,
    0,
    signal,
  );
}

export async function probePictureTrim(
  request: PictureTrimRequest,
  signal?: AbortSignal,
) {
  return runJsonJob<{
    firstObservedTick: number | null;
    coveringTick: number | null;
    lastTick: number | null;
    seekFromMicros: number | null;
  }>(
    { kind: 'pictureTrim', request },
    `checking the picture trim in '${request.path}'`,
    1024,
    signal,
    60_000,
  );
}

export async function readEmbeddedFrameWindow(
  request: EmbeddedFrameRequest,
  signal?: AbortSignal,
): Promise<EmbeddedFrameWindow | undefined> {
  const maxFrames = 8;
  const maxPngBytes = 2 * 1024 * 1024;
  const bytes = await runMediaJob(
    { kind: 'embeddedFrames', request },
    `sampling embedded video '${request.path}'`,
    12 + maxFrames * (12 + maxPngBytes),
    signal,
    undefined,
    60_000,
  );
  if (!bytes.length) return;
  const invalid = () =>
    new MediaError('OpenCut returned an invalid embedded video window.');
  if (bytes.length < 12) throw invalid();
  const endTick = bytes.readBigInt64LE();
  const count = bytes.readUInt32LE(8);
  if (count < 2 || count > maxFrames) throw invalid();
  const frames: EmbeddedFrameWindow['frames'] = [];
  let offset = 12;
  for (let i = 0; i < count; i++) {
    if (offset + 12 > bytes.length) throw invalid();
    const tick = bytes.readBigInt64LE(offset);
    const length = bytes.readUInt32LE(offset + 8);
    offset += 12;
    if (
      length < 8 ||
      length > maxPngBytes ||
      offset + length > bytes.length ||
      tick >= endTick ||
      (i > 0 && tick <= frames[i - 1]!.tick)
    )
      throw invalid();
    const png = bytes.subarray(offset, offset + length);
    if (!png.subarray(0, 8).equals(pngSignature)) throw invalid();
    frames.push({ tick, png });
    offset += length;
  }
  if (offset !== bytes.length) throw invalid();
  return { endTick, frames, bytes: bytes.length };
}

export async function countDecodedVideo(path: string, signal?: AbortSignal) {
  const result = await runMediaJob(
    { kind: 'countVideo', path },
    `counting decoded frames in '${path}'`,
    8,
    signal,
  );
  if (!result.length) return undefined;
  if (result.length !== 8)
    throw new MediaError(
      'OpenCut media engine returned an incomplete frame count.',
    );
  return Number(result.readBigUInt64LE());
}

type PacketInspection =
  | {
      status: 'ready';
      extradataHash: string;
      step: number;
      packetHash: string;
      timingHash: string;
      frameCount: number;
      packets?: EncodedPacket[];
      randomAccess?: number[];
    }
  | {
      status: 'timing';
      field: 'pts' | 'dts' | 'duration';
      expected: number;
      actual: number;
      frame: number;
    }
  | { status: 'missing' }
  | { status: 'limit' };

export async function scanPicturePackets(
  path: string,
  timeBase: string,
  details: boolean,
  accessCodec: string | undefined,
  signal?: AbortSignal,
): Promise<PacketInspection> {
  try {
    return await runJsonJob<PacketInspection>(
      {
        kind: 'picturePackets',
        path,
        timeBase,
        details,
        ...(accessCodec !== undefined && { accessCodec }),
      },
      'verifying encoded picture packets',
      details ? 64 * 1024 * 1024 : 4 * 1024 * 1024,
      signal,
    );
  } catch (error) {
    if (error instanceof ResponseLimitError) return { status: 'limit' };
    throw error;
  }
}

export async function analyzeDialogueProfile(
  path: string,
  signal?: AbortSignal,
): Promise<DialogueProfile> {
  return runJsonJob(
    { kind: 'dialogueProfile', path },
    'profiling dialogue',
    64 * 1024 * 1024,
    signal,
    120_000,
  );
}

export async function writeReviewAudio(
  job: Omit<Extract<Job, { kind: 'renderReviewAudio' }>, 'kind'>,
  signal?: AbortSignal,
) {
  await runMediaJob(
    { kind: 'renderReviewAudio', ...job },
    'rendering synchronized review audio',
    128,
    signal,
    undefined,
    600_000,
  );
}

export async function compareEncodedAudio(
  approved: string,
  delivered: string,
  includeTiming: boolean,
  signal?: AbortSignal,
): Promise<Omit<AudioPacketComparison, 'approvedMaster'>> {
  return runJsonJob(
    { kind: 'compareAudioPackets', approved, delivered, includeTiming },
    'hashing audio packets',
    32 * 1024 * 1024,
    signal,
  );
}

export async function runPictureRender(
  args: string[],
  control: MediaToolControl,
) {
  checkRenderSignal(control.signal);
  const serialized = JSON.stringify({ args, maxFileBytes: renderFileLimit() });
  if (Buffer.byteLength(serialized) > 4 * 1024 * 1024)
    throw new MediaError('Picture render plan exceeds 4 MiB.');
  await runMediaJob(
    { kind: 'renderPicture' },
    control.stage ?? 'rendering picture',
    4 * 1024 * 1024,
    control.signal,
    undefined,
    600_000,
    { ...control, picturePlan: Buffer.from(serialized) },
  );
}

export async function verifyPictureRange(
  path: string,
  start: number,
  end: number,
  signal?: AbortSignal,
) {
  await runMediaJob(
    { kind: 'verifyPictureRange', path, start, end },
    `verifying picture range [${start}, ${end}) in '${path}'`,
    128,
    signal,
  );
}
