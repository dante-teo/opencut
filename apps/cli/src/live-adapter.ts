import { randomUUID } from 'node:crypto';
import { mkdir, realpath, rm, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import {
  audioSourceSeek,
  isStillImage,
  SourceChangedError,
  withDefaultRenderBudget,
} from '@opencut/media';
import { videoRecipeCacheDirectory } from '@opencut/core/video';
import type { CompiledVideo } from '@opencut/core/video';
import {
  copyVideoInput,
  evaluateLiveVideo,
  hashJson,
  identifyVideoInput,
  liveTimeline,
  scrubPictureKey,
  previewPinnedVideo,
  videoInputIdentity,
  type ClipPreviewSource,
  type VideoInput,
  type VideoSourceProbes,
} from '@opencut/core/video-live';
import { readParams } from './json-argument.js';
import { readMixControls } from './mix-options.js';
import type { LiveOptions } from './live-preview.js';

const protocol = 1;
const [options, outputDirectory] = process.argv.slice(2);
if (!options || !outputDirectory)
  throw new Error('Live Preview adapter requires an owner.');
const config = JSON.parse(options) as LiveOptions;
// The compiler also canonicalizes media paths. Use the same root for snapshots
// and for checking their ownership, including under a symlinked TMPDIR.
const directory = await realpath(outputDirectory);
const runtime = join(directory, 'adapter');
const sources = join(runtime, 'sources');
const derived = videoRecipeCacheDirectory(config.processing.cacheDirectory);
const sourceLimit = Number(process.env.OPENCUT_LIVE_SOURCE_BYTES);
const maxTemporaryBytes = Number(process.env.OPENCUT_LIVE_RENDER_BYTES);
if (
  ![sourceLimit, maxTemporaryBytes].every(
    (bytes) => Number.isSafeInteger(bytes) && bytes > 0,
  )
)
  throw new Error('Invalid Live Preview temporary storage budget.');
let sourceBytes = 0;

type Command = {
  protocol: number;
  requestId: number;
  generation: number;
} & (
  | { op: 'evaluate' | 'resolve' | 'release' | 'cancel' }
  | { op: 'frame' | 'window' | 'full'; start: number; end: number }
);
type Handle = {
  inputs: Map<string, VideoInput>;
  snapshots: Set<string>;
  evaluated?: Awaited<ReturnType<typeof evaluateLiveVideo>>;
  render?: { preview: ReturnType<typeof previewPinnedVideo>; quick: boolean };
  mix?: Awaited<ReturnType<typeof readMixControls>>;
  signal: AbortSignal;
  command: Command;
};

const handles = new Map<number, Handle>();
type SourceSnapshot = {
  path: string;
  original: string;
  bytes: number;
  refs: number;
};
const snapshots = new Map<string, Promise<SourceSnapshot>>();
const probes: VideoSourceProbes = new Map();
let running:
  { command: Command; abort: AbortController; task: Promise<void> } | undefined;
let closing = false;

function send(command: Command, data: object) {
  process.stdout.write(
    JSON.stringify({
      protocol,
      requestId: command.requestId,
      generation: command.generation,
      ...data,
    }) + '\n',
  );
}

function verifyInputs(handle: Handle) {
  handle.signal.throwIfAborted();
  for (const { path, identity } of handle.inputs.values())
    if (videoInputIdentity(path) !== identity)
      throw new Error('Input changed while preparing Live Preview: ' + path);
}

function contains(directory: string, file: string) {
  const from = relative(directory, file);
  return (
    from === '' ||
    (!isAbsolute(from) && from !== '..' && !from.startsWith('../'))
  );
}

async function release(generation: number) {
  const handle = handles.get(generation);
  if (!handle) return;
  handles.delete(generation);
  for (const key of handle.snapshots) {
    const snapshot = await snapshots.get(key)!;
    if (--snapshot.refs === 0) {
      snapshots.delete(key);
      probes.delete(snapshot.path);
      await rm(snapshot.path, { force: true });
      sourceBytes -= snapshot.bytes;
    }
  }
}

function prepareSnapshot(path: string, identity: string, signal: AbortSignal) {
  const suffix = extname(path);
  const key = JSON.stringify([identity, suffix]);
  let pending = snapshots.get(key);
  if (!pending) {
    pending = (async () => {
      const destination = join(sources, randomUUID() + suffix);
      const { size: bytes } = await stat(path);
      if (sourceBytes + bytes > sourceLimit)
        throw new Error(
          'Live Preview source snapshots exceed the 3 GiB session limit.',
        );
      sourceBytes += bytes;
      try {
        await mkdir(dirname(destination), { recursive: true });
        await copyVideoInput(path, identity, destination, signal);
        return { path: destination, original: path, bytes, refs: 0 };
      } catch (error) {
        await rm(destination, { force: true });
        sourceBytes -= bytes;
        throw error;
      }
    })().catch((error: unknown) => {
      snapshots.delete(key);
      throw error;
    });
    snapshots.set(key, pending);
  }
  return { key, pending };
}

async function evaluate(command: Command, signal: AbortSignal) {
  const handle: Handle = {
    inputs: new Map(),
    snapshots: new Set(),
    signal,
    command,
  };
  handles.set(command.generation, handle);
  const record = (input: VideoInput) => {
    if (contains(directory, input.path) || handle.inputs.has(input.path))
      return;
    handle.inputs.set(input.path, input);
    send(handle.command, {
      event: 'input',
      path: input.path,
      identity: input.identity,
    });
  };
  for (const file of config.watchFiles)
    record(identifyVideoInput(file, 'source'));
  const params = await readParams(config.values.params, signal);
  const mix = await readMixControls(config.values, signal);
  handle.mix = mix;
  const evaluated = await evaluateLiveVideo(config.file, {
    signal,
    params,
    audioMixEdit: mix.audioMixEdit,
    musicSelection: mix.musicSelection,
    preview: true,
    quality: config.quality,
    processing: config.processing,
    probes,
    inputs: {
      record,
      async snapshotMedia(file, kind = 'media') {
        const canonical = await realpath(file).catch(() => file);
        const input = identifyVideoInput(canonical, kind);
        if (!contains(derived, canonical)) record(input);
        if (input.identity === null)
          throw new Error('Cannot read ' + kind + ' file: ' + file);
        const { key, pending } = prepareSnapshot(
          canonical,
          input.identity,
          handle.signal,
        );
        const snapshot = await pending;
        if (!handle.snapshots.has(key)) {
          handle.snapshots.add(key);
          snapshot.refs++;
        }
        if (snapshot.original !== canonical) {
          const observed = videoInputIdentity(canonical);
          if (observed !== input.identity)
            throw new SourceChangedError(
              canonical,
              'Live Preview source snapshot',
              input.identity,
              observed,
            );
        }
        return snapshot.path;
      },
    },
  });
  verifyInputs(handle);
  handle.evaluated = evaluated;
  return { timeline: evaluated.timeline, empty: evaluated.empty };
}

function clipPreviewSources({
  visualClips,
  audioClips,
  sourceMetadata,
}: Awaited<ReturnType<CompiledVideo['resolveRender']>>) {
  const previews = new Map<string, ClipPreviewSource>();
  const pinnedMetadata = (path: string | undefined) =>
    path && contains(sources, path) ? sourceMetadata.get(path) : undefined;
  for (const clip of visualClips) {
    const metadata = pinnedMetadata(clip.path);
    if (!metadata?.video) continue;
    const { clipId } = clip;
    const { path, video: stream } = metadata;
    if (isStillImage(metadata)) {
      previews.set(clipId, {
        thumbnail: { path, stream: stream.index, sampling: { kind: 'still' } },
      });
      continue;
    }
    const [numerator = 0, denominator = 0] =
      stream.timeBase?.split('/').map(Number) ?? [];
    if (
      !Number.isSafeInteger(numerator) ||
      !Number.isSafeInteger(denominator) ||
      numerator <= 0 ||
      denominator <= 0
    )
      continue;
    const containerStart = metadata.startTimeSeconds ?? 0;
    const freeze = 'freezeFrame' in clip ? clip.freezeFrame : undefined;
    previews.set(clipId, {
      thumbnail: {
        path,
        stream: stream.index,
        sampling: {
          kind: 'video',
          containerStart,
          streamStart: stream.startTimeSeconds ?? containerStart,
          timeBase: { numerator, denominator },
          ...(freeze && { freeze }),
        },
      },
    });
  }
  for (const { required, clipId, path } of audioClips) {
    if (!required) continue;
    const metadata = pinnedMetadata(path);
    if (metadata?.audio)
      previews.set(clipId, {
        waveform: {
          path: metadata.path,
          stream: metadata.audio.index,
          seekOffset: audioSourceSeek(metadata, 0),
        },
      });
  }
  return previews;
}

async function execute(command: Command, signal: AbortSignal) {
  if (command.op === 'evaluate') return evaluate(command, signal);
  if (command.op === 'release') return release(command.generation);
  if (command.op === 'cancel') return;
  const handle = handles.get(command.generation);
  if (!handle?.evaluated || !handle.mix)
    throw new Error('Preview revision is unavailable.');
  handle.signal = signal;
  handle.command = command;
  if (command.op === 'resolve') {
    verifyInputs(handle);
    const { evaluated } = handle;
    if (evaluated.empty) {
      const { timeline } = evaluated;
      return { timeline, revision: hashJson(timeline) };
    }
    const video = await withDefaultRenderBudget(
      signal,
      () => evaluated.resolve(signal),
      { maxTemporaryBytes },
    );
    verifyInputs(handle);
    const pinnedPlan = await video.resolveRender();
    const { sourceMetadata, ...plan } = pinnedPlan;
    const timeline = liveTimeline(
      video.project,
      video.definition,
      clipPreviewSources(pinnedPlan),
    );
    const { audioComparison } = handle.mix;
    const revision = hashJson([
      'live-preview-v1',
      config.size,
      config.frameRateLimit,
      config.quality,
      audioComparison,
      plan,
      [...sourceMetadata].map(([file]) => [file, video.sourceIdentity(file)]),
    ]);
    verifyInputs(handle);
    // Pixel-exact scenes and motion-blur surfaces keep their authored dimensions.
    handle.render = {
      preview: previewPinnedVideo(video, pinnedPlan, runtime),
      quick: !plan.visualClips.some(
        ({ graphic }) =>
          graphic?.sampling === 'exact' || graphic?.motionBlur !== undefined,
      ),
    };
    return {
      timeline: {
        ...timeline,
        scrubKey: scrubPictureKey(pinnedPlan, (path) =>
          video.sourceIdentity(path),
        ),
        frameCount: video.frameCount,
      },
      revision,
    };
  }

  if (!handle.render || !('start' in command))
    throw new Error('This revision has no renderable frames.');
  const { start, end, op } = command;
  const { audioComparison, audioMixCacheDirectory } = handle.mix;
  const output = join(
    directory,
    'media-' + command.requestId + (op === 'frame' ? '.png' : '.mp4'),
  );
  const controls = {
    signal,
    maxDimension: config.size,
    quality: config.quality,
    audioComparison,
    audioMixCacheDirectory,
  };
  const { preview, quick } = handle.render;
  const playbackControls = {
    ...controls,
    quick,
    maxFrameRate: config.frameRateLimit,
  };
  try {
    await mkdir(runtime, { recursive: true, mode: 0o700 });
    const result = await withDefaultRenderBudget<{
      width: number;
      height: number;
    }>(
      signal,
      () =>
        op === 'frame'
          ? preview.frame(start, output, {
              ...controls,
              previewAtSize: quick,
            })
          : op === 'window'
            ? preview.clip(
                { startFrame: start, endFrame: end },
                output,
                playbackControls,
              )
            : preview.full(output, playbackControls),
      { maxTemporaryBytes },
    );
    signal.throwIfAborted();
    return {
      width: result.width,
      height: result.height,
      quality: config.quality,
      composition: quick ? 'preview-size' : 'project-size',
    };
  } catch (error) {
    await rm(output, { force: true });
    throw error;
  }
}

const input = createInterface({ input: process.stdin });
function close() {
  if (closing) return;
  closing = true;
  input.close();
  process.stdin.destroy();
  running?.abort.abort();
  void (running?.task ?? Promise.resolve()).finally(() => process.exit(0));
}
input.on('line', (line) => {
  const command = JSON.parse(line) as Command;
  if (command.protocol !== protocol) {
    close();
    return;
  }
  if (command.op === 'cancel') {
    if (running?.command.requestId === command.requestId) running.abort.abort();
    return;
  }
  if (closing || running) {
    send(command, { event: 'error', message: 'Preview adapter is busy.' });
    return;
  }
  const abort = new AbortController();
  const task = execute(command, abort.signal)
    .then(
      (result) => send(command, { event: 'done', result }),
      (error: unknown) =>
        send(command, {
          event: 'error',
          cancelled: abort.signal.aborted,
          message: error instanceof Error ? error.message : String(error),
        }),
    )
    .finally(() => {
      running = undefined;
    });
  running = { command, task, abort };
});
input.on('close', close);
process.on('SIGTERM', close);
process.on('SIGINT', close);

process.stdout.on('error', close);
