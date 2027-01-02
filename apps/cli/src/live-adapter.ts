import { liveDisk } from './live-disk.js';
import { availableParallelism, freemem, totalmem } from 'node:os';
import { planPlayback, previewDependencies } from './live-sections.js';
import { liveMix } from './live-mix.js';
import { randomUUID } from 'node:crypto';
import { mkdir, realpath, rm, stat, statfs } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import * as Media from '@opencut/media';
import {
  videoRecipeCacheDirectory,
  withDeliveryProfile,
} from '@opencut/core/video';
import type { CompiledVideo } from '@opencut/core/video';
import {
  copyVideoInput,
  audioInputKey,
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
import { readJsonArgument, readParams } from './json-argument.js';
import { readMixControls } from './mix-options.js';
import {
  previewSettings,
  type LiveOptions,
  type PreviewSettings,
} from './live-preview.js';

const protocol = 1;
const [options, outputDirectory] = process.argv.slice(2);
if (!options || !outputDirectory)
  throw new Error('Live Preview adapter requires an owner.');
const config = JSON.parse(options) as LiveOptions;
const directory = await realpath(outputDirectory);
const runtime = join(directory, 'adapter');
const sources = join(runtime, 'sources');
const derived = videoRecipeCacheDirectory(config.processing.cacheDirectory);
const disk = liveDisk(
  join(derived, 'live-v1'),
  Number(process.env.OPENCUT_LIVE_DISK_BYTES ?? 512 * 1024 ** 2),
);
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
  | {
      op: 'frame' | 'window' | 'full';
      start: number;
      end: number;
      pictures?: { path: string; frames: number }[];
    }
);
type Handle = {
  settings: PreviewSettings;
  inputs: Map<string, VideoInput>;
  snapshots: Set<string>;
  bindings: Map<string, string>;
  evaluated?: Awaited<ReturnType<typeof evaluateLiveVideo>>;
  render?: {
    preview: ReturnType<typeof previewPinnedVideo>;
    quick: boolean;
    reviewAudioKey?: string | undefined;
    playback: ReturnType<typeof planPlayback> | undefined;
  };
  mix?: Awaited<ReturnType<typeof readMixControls>>;
  signal: AbortSignal;
  command: Command;
};

const scrubGraphics = Media.previewGraphicsSession();
const mixCache = liveMix(runtime, maxTemporaryBytes);
let reviewAudio: { key: string; path: string; identity: string } | undefined;
async function allowParallelRender(size: number) {
  return (
    availableParallelism() >= 6 &&
    totalmem() >= 12 * 1024 ** 3 &&
    freemem() > 1024 ** 3 &&
    size <= 1280 &&
    (await statfs(directory).then(
      (s) => s.bavail * s.bsize > 8 * 1024 ** 3,
      () => false,
    ))
  );
}

const handles = new Map<number, Handle>();
type SourceSnapshot = {
  path: string;
  original: string;
  bytes: number;
  refs: number;
};
const snapshots = new Map<string, Promise<SourceSnapshot>>();
const probes: VideoSourceProbes = new Map();
const running = new Map<
  number,
  { abort: AbortController; task: Promise<void> }
>();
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
    settings: config,
    inputs: new Map(),
    snapshots: new Set(),
    bindings: new Map(),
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
  const path = config.values['preview-settings'];
  if (path)
    handle.settings = previewSettings(
      config,
      await readJsonArgument('preview-settings', path, signal, 4096),
    );
  const params = await readParams(config.values.params, signal);
  const mix = await readMixControls(config.values, signal);
  handle.mix = mix;
  const evaluate = () =>
    evaluateLiveVideo(config.file, {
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
          handle.bindings.set(snapshot.path, key);
          if (!handle.snapshots.has(key)) {
            handle.snapshots.add(key);
            snapshot.refs++;
          }
          if (snapshot.original !== canonical) {
            const observed = videoInputIdentity(canonical);
            if (observed !== input.identity)
              throw new Media.SourceChangedError(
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
  const evaluated = await (config.values.profile
    ? withDeliveryProfile(config.values.profile, evaluate)
    : evaluate());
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
    if (Media.isStillImage(metadata)) {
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
          seekOffset: Media.audioSourceSeek(metadata, 0),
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
  const { size, frameRateLimit } = handle.settings;
  if (command.op === 'resolve') {
    handle.signal = signal;
    handle.command = command;
    verifyInputs(handle);
    const { evaluated } = handle;
    if (evaluated.empty) {
      const { timeline } = evaluated;
      return { timeline, revision: hashJson(timeline) };
    }
    const video = await Media.withDefaultRenderBudget(
      signal,
      () => evaluated.resolve(signal),
      { maxTemporaryBytes },
    );
    verifyInputs(handle);
    const pinnedPlan = await video.resolveRender();
    const dependencies = previewDependencies(pinnedPlan, video.project.clips);
    const { sourceMetadata, ...plan } = dependencies;
    const timeline = liveTimeline(
      video.project,
      video.definition,
      clipPreviewSources(pinnedPlan),
    );
    const { audioComparison } = handle.mix;
    const renderer = hashJson([
      'live-preview-v2',
      videoInputIdentity(process.argv[1]!),
      process.env.OPENCUT_PICTURE_BACKEND,
    ]);
    const revision = hashJson([
      renderer,
      size,
      frameRateLimit,
      config.quality,
      audioComparison,
      plan,
      [...sourceMetadata].map(([file]) => [file, video.sourceIdentity(file)]),
    ]);
    verifyInputs(handle);
    const quick = !plan.visualClips.some(
      ({ graphic }) =>
        graphic?.sampling === 'exact' || graphic?.motionBlur !== undefined,
    );
    const playback = config.recording
      ? undefined
      : planPlayback(
          dependencies,
          (path) => video.sourceIdentity(path),
          {
            ...config,
            size,
            frameRateLimit,
            review: config.values.review,
            ...(config.values.review && {
              subtitleRasters: await Media.previewSubtitleRasters({
                ...plan,
                previewAtSize: quick,
                maxDimension: size,
                signal,
              }),
            }),
            renderer,
            audioComparison,
            quick,
          },
          handle.bindings,
        );
    let reviewAudioKey: string | undefined;
    if (config.values.review) {
      try {
        reviewAudioKey = hashJson([
          audioInputKey(video, pinnedPlan),
          audioComparison,
          video.audioMixEdit,
        ]);
      } catch (error) {
        if (
          Media.findSourceChange(error) ||
          !(error instanceof Media.MediaError)
        )
          throw error;
        signal.throwIfAborted();
      }
    } else await mixCache.select(playback?.mixKey, pinnedPlan, audioComparison);
    handle.render = {
      preview: previewPinnedVideo(video, pinnedPlan, runtime),
      quick,
      reviewAudioKey,
      playback,
    };

    const scrub = scrubPictureKey(pinnedPlan, (path) =>
      video.sourceIdentity(path),
    );
    return {
      timeline: {
        ...timeline,
        scrubKey: scrub && hashJson([size, frameRateLimit, scrub]),
        frameCount: video.frameCount,
      },
      parallel: !!playback && quick && (await allowParallelRender(size)),
      sections: playback?.sections ?? [],
      canJoin: playback?.canJoin ?? false,
      revision,
    };
  }

  if (!handle.render || !('start' in command))
    throw new Error('This revision has no renderable frames.');
  const { start, end, op, pictures } = command;
  const { audioComparison, audioMixCacheDirectory } = handle.mix;
  const output = join(
    directory,
    'media-' + command.requestId + (op === 'frame' ? '.png' : '.mp4'),
  );
  const controls = {
    signal,
    maxDimension: size,
    quality: config.quality,
    audioComparison,
    audioMixCacheDirectory,
  };
  const { preview, quick, playback, reviewAudioKey } = handle.render;
  const key =
    op === 'window'
      ? playback?.sections.find((s) => s.start === start && s.end === end)?.key
      : undefined;
  const settings = {
    quality: config.quality,
    composition: quick ? 'preview-size' : 'project-size',
  };
  const review = !!config.values.review;
  if (key && !review) {
    const hit = await disk.restore(key, output);
    if (hit) return { ...settings, ...hit, restored: true };
  }
  const playbackControls = {
    ...controls,
    quick,
    maxFrameRate: frameRateLimit,
  };
  const range = { startFrame: start, endFrame: end };
  async function render() {
    if (op === 'frame')
      return preview.frame(start, output, {
        ...controls,
        previewAtSize: quick,
      });
    if (review) {
      if (op === 'window')
        return preview.section(range, output, playbackControls);
      const prior =
        reviewAudio &&
        reviewAudio.key === reviewAudioKey &&
        videoInputIdentity(reviewAudio.path) === reviewAudio.identity
          ? { path: reviewAudio.path, identity: reviewAudio.identity }
          : undefined;
      const result = await preview.review(
        output,
        { ...playbackControls, previewPictures: pictures },
        prior,
      );
      signal.throwIfAborted();
      if (reviewAudioKey) {
        const identity = videoInputIdentity(output);
        if (identity)
          reviewAudio = { key: reviewAudioKey, path: output, identity };
      }
      return result;
    }
    const options = {
      ...playbackControls,
      previewPcm: await mixCache.read(
        playback?.mixKey,
        op === 'window' && start > 0,
        signal,
      ),
      previewPictures: pictures,
    };
    return op === 'window'
      ? preview.clip(range, output, options)
      : preview.full(output, options);
  }
  try {
    await mkdir(runtime, { recursive: true, mode: 0o700 });
    const result = await Media.withDefaultRenderBudget(
      signal,
      op === 'frame' ? () => scrubGraphics.run(render) : render,
      {
        maxTemporaryBytes,
      },
    );
    signal.throwIfAborted();
    if (key && !review) await disk.store(key, output, result);
    return {
      width: result.width,
      height: result.height,
      ...settings,
      ...('reviewReuse' in result && { reviewReuse: result.reviewReuse }),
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
  for (const job of running.values()) job.abort.abort();
  void Promise.allSettled([...running.values()].map((job) => job.task)).finally(
    () => scrubGraphics.close().finally(() => process.exit(0)),
  );
}
input.on('line', (line) => {
  const command = JSON.parse(line) as Command;
  if (command.protocol !== protocol) {
    close();
    return;
  }
  if (command.op === 'cancel') {
    running.get(command.requestId)?.abort.abort();
    return;
  }
  if (closing || running.size >= 2) {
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
      running.delete(command.requestId);
    });
  running.set(command.requestId, { task, abort });
});
input.on('close', close);
process.on('SIGTERM', close);
process.on('SIGINT', close);

process.stdout.on('error', close);
