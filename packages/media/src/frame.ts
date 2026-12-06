import { createOutputScratch } from './output-scratch.js';
import { LRUCache } from 'lru-cache';
import { link, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { probeMedia } from './probe.js';
import type { MediaMetadata } from './probe.js';
import { readEmbeddedFrameWindow } from './media-engine.js';
import { MediaError, runMediaTool } from './process.js';
import { fitDisplayScale } from './video-filter.js';
import { pictureInputMatrix } from './picture-color.js';

export interface FrameResult {
  path: string;
  sourcePath: string;
  timestampSeconds: number;
  streamIndex: number;
}

export async function extractFrame(
  file: string,
  timestampSeconds: number,
  output: string,
  signal?: AbortSignal,
): Promise<FrameResult> {
  if (!Number.isFinite(timestampSeconds) || timestampSeconds < 0) {
    throw new MediaError(
      'Frame timestamp must be a finite, nonnegative number of seconds.',
    );
  }
  const path = resolve(output);
  if (extname(path).toLowerCase() !== '.png') {
    throw new MediaError('Frame output must have a .png extension.');
  }
  const media = await probeMedia(file, signal);
  const { video } = media;
  if (!video) throw new MediaError('Media has no video stream to extract.');
  // -ss is relative to the input start; a stream's duration is only its length.
  // Use its end in that same time base, or fall back to the reported media duration
  // when stream timing is incomplete. Unknown bounds are checked by decoding.
  const endSeconds =
    video.durationSeconds !== null &&
    video.startTimeSeconds !== null &&
    media.startTimeSeconds !== null
      ? video.startTimeSeconds - media.startTimeSeconds + video.durationSeconds
      : media.durationSeconds;
  if (endSeconds !== null && timestampSeconds >= endSeconds) {
    throw new MediaError(
      `Frame timestamp ${timestampSeconds}s is out of range; it must be less than ${endSeconds}s.`,
    );
  }
  const png = await runMediaTool(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-ss',
      // FFmpeg rejects exponential notation; its time base is microseconds.
      timestampSeconds.toFixed(6),
      '-i',
      media.path,
      '-map',
      `0:${video.index}`,
      '-frames:v',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2pipe',
      'pipe:1',
    ],
    64 * 1024 * 1024,
    60_000,
    { signal },
  );
  if (!png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    throw new MediaError(
      'ffmpeg produced no PNG frame at the requested timestamp (possibly beyond the last decodable frame).',
    );
  }
  signal?.throwIfAborted();
  let directory: string | undefined;
  try {
    directory = await createOutputScratch(dirname(path), 'opencut-frame-');
    const staged = join(directory, 'frame.png');
    await writeFile(staged, png, { flag: 'wx', signal });
    signal?.throwIfAborted();
    // Publish the completed file exclusively, including when the path is a symlink.
    await link(staged, path);
  } catch (error) {
    signal?.throwIfAborted();
    const exists =
      error instanceof Error && 'code' in error && error.code === 'EEXIST';
    throw new MediaError(
      exists
        ? `Refusing to overwrite existing output '${path}'.`
        : `Cannot create frame output '${path}'.`,
      { cause: error },
    );
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
  return {
    path,
    sourcePath: media.path,
    timestampSeconds,
    streamIndex: video.index,
  };
}

/** Read integer presentation timestamps around a seek point on the input clock. */
export async function readVideoPresentationTicks(
  path: string,
  streamIndex: number,
  from: number | undefined,
  to: number,
  signal?: AbortSignal,
  inputArguments: string[] = [],
) {
  const frames = await runMediaTool(
    'ffprobe',
    [
      '-v',
      'error',
      '-threads',
      '2',
      '-select_streams',
      String(streamIndex),
      '-read_intervals',
      `${from?.toFixed(6) ?? ''}%${to.toFixed(6)}`,
      '-show_frames',
      '-show_entries',
      'frame=best_effort_timestamp',
      '-of',
      'csv=p=0',
      ...inputArguments,
      path,
    ],
    4 * 1024 * 1024,
    60_000,
    { signal },
  );
  const ticks: number[] = [];
  for (const line of frames.toString().split('\n')) {
    if (!/^-?\d/.test(line)) continue;
    const pts = Number(line.split(',')[0]);
    if (Number.isSafeInteger(pts)) ticks.push(pts);
  }
  return ticks;
}

type ExactSourceTime = { numerator: bigint; denominator: bigint };
type EmbeddedFrameWindow = NonNullable<
  Awaited<ReturnType<typeof readEmbeddedFrameWindow>>
>;

function videoTimeBase(video: NonNullable<MediaMetadata['video']>) {
  const [numerator, denominator] = (video.timeBase ?? '')
    .split('/')
    .map(Number);
  if (
    numerator === undefined ||
    denominator === undefined ||
    !Number.isSafeInteger(numerator) ||
    !Number.isSafeInteger(denominator) ||
    numerator <= 0 ||
    denominator <= 0
  )
    return;
  return { numerator, denominator };
}

function windowFrame(
  window: EmbeddedFrameWindow,
  time: ExactSourceTime,
  originMicros: number,
  timeBase: NonNullable<ReturnType<typeof videoTimeBase>>,
) {
  const sample =
    (time.numerator * 1_000_000n + BigInt(originMicros) * time.denominator) *
    BigInt(timeBase.denominator);
  const unit = BigInt(timeBase.numerator) * time.denominator * 1_000_000n;
  if (sample >= window.endTick * unit) return;
  return window.frames.findLast(({ tick }) => tick * unit <= sample)?.png;
}

function nextEmbeddedSample(previous: ExactSourceTime, time: ExactSourceTime) {
  const delta =
    time.numerator * previous.denominator -
    previous.numerator * time.denominator;
  return delta > 0n && delta * 4n <= previous.denominator * time.denominator;
}

/** Reuse immutable browser resources within one render of pinned media. */
export function createEmbeddedMediaSampler() {
  const completed = new LRUCache<string, string>({
    max: 128,
    maxSize: 32 * 1024 * 1024,
    sizeCalculation: (resource) => resource.length * 2,
  });
  const windows = new LRUCache<string, EmbeddedFrameWindow>({
    max: 4,
    maxSize: 32 * 1024 * 1024,
    sizeCalculation: (window) => window.bytes,
  });
  const previousSamples = new LRUCache<string, ExactSourceTime>({ max: 128 });
  const unavailableWindows = new LRUCache<string, true>({ max: 128 });
  const pending = new Map<
    string,
    {
      signal: AbortSignal | undefined;
      resource: Promise<string>;
    }
  >();
  return async (
    source: MediaMetadata,
    identity: string,
    time: ExactSourceTime,
    signal?: AbortSignal,
  ) => {
    signal?.throwIfAborted();
    if (time.numerator < 0n || time.denominator <= 0n)
      throw new MediaError('Frame is outside source bounds.');
    let a = time.numerator;
    let b = time.denominator;
    while (b !== 0n) [a, b] = [b, a % b];
    const { video } = source;
    const timeBase = video && videoTimeBase(video);
    const originMicros = Math.round((source.startTimeSeconds ?? 0) * 1_000_000);
    const matrix =
      video &&
      pictureInputMatrix(
        video.colorSpace,
        video.width ?? 0,
        video.height ?? 0,
        video.codec,
      );
    const sourceKey = JSON.stringify([
      source.path,
      identity,
      video?.index,
      timeBase,
      originMicros,
      matrix,
    ]);
    const exact = {
      numerator: time.numerator / a,
      denominator: time.denominator / a,
    };
    const key = JSON.stringify([
      sourceKey,
      exact.numerator.toString(),
      exact.denominator.toString(),
    ]);
    const previous = previousSamples.get(sourceKey);
    previousSamples.set(sourceKey, exact);
    const cached = completed.get(key);
    if (cached) return cached;
    const inflight = pending.get(key);
    if (inflight && inflight.signal === signal) return inflight.resource;
    const resource = (async () => {
      let png: Buffer | undefined;
      const seconds = Number(time.numerator) / Number(time.denominator);
      if (
        video &&
        timeBase &&
        matrix &&
        Number.isSafeInteger(originMicros) &&
        Number.isFinite(seconds) &&
        seconds < (source.durationSeconds ?? Infinity)
      ) {
        const window = windows.get(sourceKey);
        if (window) png = windowFrame(window, exact, originMicros, timeBase);
        if (
          !png &&
          previous &&
          nextEmbeddedSample(previous, exact) &&
          !unavailableWindows.has(sourceKey)
        ) {
          const decoded = await readEmbeddedFrameWindow(
            {
              path: source.path,
              stream: video.index,
              originMicros,
              timeBaseNumerator: timeBase.numerator,
              timeBaseDenominator: timeBase.denominator,
              sampleNumerator: exact.numerator.toString(),
              sampleDenominator: exact.denominator.toString(),
              scaleFilter: fitDisplayScale(640, 360, matrix),
            },
            signal,
          );
          if (decoded) {
            signal?.throwIfAborted();
            windows.set(sourceKey, decoded);
            png = windowFrame(decoded, exact, originMicros, timeBase);
          } else unavailableWindows.set(sourceKey, true);
        }
      }
      png ??= await decodeStillFrame(source, time, false, signal);
      signal?.throwIfAborted();
      const value = 'data:image/png;base64,' + png.toString('base64');
      completed.set(key, value);
      return value;
    })();
    // Separate cancellation domains may use completed samples, but each
    // active decode stays owned by the request that can cancel it.
    if (!inflight) pending.set(key, { signal, resource });
    try {
      return await resource;
    } finally {
      if (pending.get(key)?.resource === resource) pending.delete(key);
    }
  };
}

/** Decode the frame covering a media timestamp using the same selection as project freeze. */
export async function decodeStillFrame(
  source: MediaMetadata,
  timestamp: number | ExactSourceTime,
  fullSize: boolean,
  signal?: AbortSignal,
  preserveSourcePixels = false,
  maxDimension?: number,
): Promise<Buffer> {
  const video = source.video;
  const exact = typeof timestamp === 'number' ? undefined : timestamp;
  const seconds =
    typeof timestamp === 'number'
      ? timestamp
      : Number(timestamp.numerator) / Number(timestamp.denominator);
  if (
    !video ||
    (exact && (exact.numerator < 0n || exact.denominator <= 0n)) ||
    !Number.isFinite(seconds) ||
    seconds < 0 ||
    seconds >= (source.durationSeconds ?? Infinity)
  )
    throw new MediaError('Frame is outside source bounds.');
  // Probe from the preceding seek point through the target, retaining VFR PTS.
  // Interval end is absolute: a relative duration would start at the seek point.
  const origin = source.startTimeSeconds ?? 0;
  const originMicros = Math.round(origin * 1_000_000);
  const target = origin + seconds;
  const timeBase = videoTimeBase(video);
  if (!timeBase)
    throw new MediaError('Video time base is unavailable for cached frames.');
  const { numerator, denominator } = timeBase;
  // ffprobe reports the container start in AV_TIME_BASE (microseconds).
  // Compare exact project times to integer PTS without rounding either side.
  let seekFrom = Math.floor(target * 1_000_000);
  let limit: { left: bigint; right: bigint } | undefined;
  if (exact) {
    const targetMicros =
      exact.numerator * 1_000_000n + BigInt(originMicros) * exact.denominator;
    limit = {
      left: BigInt(numerator) * exact.denominator * 1_000_000n,
      right: targetMicros * BigInt(denominator),
    };
    // Integer division truncates toward zero. Seek no later than the target.
    const floor =
      targetMicros < 0n
        ? targetMicros - (exact.denominator - 1n)
        : targetMicros;
    seekFrom = Number(floor / exact.denominator);
  }
  const coveringTick = async (from: number | undefined) => {
    let covering: number | undefined;
    for (const ticks of await readVideoPresentationTicks(
      source.path,
      video.index,
      from,
      target + 1,
      signal,
    )) {
      if (
        (covering === undefined || ticks > covering) &&
        (limit
          ? BigInt(ticks) * limit.left <= limit.right
          : (ticks * numerator) / denominator <= target)
      )
        covering = ticks;
    }
    return covering;
  };
  let presentationTicks = await coveringTick(seekFrom / 1_000_000);
  // Some demuxers land after a requested timestamp inside a VFR gap.
  // Only widen the seek when the initial probe did not see a predecessor.
  for (let preroll = 1_000_000; presentationTicks === undefined; preroll *= 2) {
    const from = seekFrom - preroll;
    if (from <= originMicros || !Number.isSafeInteger(from)) {
      presentationTicks = await coveringTick(undefined);
      break;
    }
    presentationTicks = await coveringTick(from / 1_000_000);
  }
  if (presentationTicks === undefined)
    throw new MediaError('No frame covers the requested source time.');
  const presentation = (presentationTicks * numerator) / denominator;
  // Seek just before the chosen PTS so microsecond rounding cannot skip it.
  const seek = Math.max(0, presentation - origin - 0.000001);
  const matrix = pictureInputMatrix(
    video.colorSpace,
    video.width ?? 0,
    video.height ?? 0,
    video.codec,
  );
  const fullWidth = `min(${maxDimension ?? 3840},iw*sar)`;
  const fullHeight = `min(${maxDimension ?? 3840},ih)`;
  const png = await runMediaTool(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-threads',
      '2',
      '-ss',
      seek.toFixed(6),
      '-i',
      source.path,
      '-map',
      `0:${video.index}`,
      '-vf',
      preserveSourcePixels
        ? `scale=in_color_matrix=${matrix}`
        : fitDisplayScale(
            fullSize ? fullWidth : 640,
            fullSize ? fullHeight : 360,
            matrix,
          ),
      '-frames:v',
      '1',
      '-threads',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2pipe',
      'pipe:1',
    ],
    (fullSize ? 64 : 2) * 1024 * 1024,
    60000,
    { signal },
  );
  if (!png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    throw new MediaError('No frame at requested source time.');
  return png;
}
