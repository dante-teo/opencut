import { countDecodedVideo, scanPicturePackets } from './media-engine.js';
import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { MediaError, runMediaTool } from './process.js';
import { probeMedia, sameFrameRate } from './probe.js';
import type { MediaMetadata } from './probe.js';
import { rasterizeTextLayer } from './text.js';
import { renderProgress } from './render-progress.js';
import type { RenderProgress } from './render-progress.js';

type Rate = { numerator: number; denominator: number };

export type EncodedPacket = {
  pts: number;
  dts: number;
  duration: number;
  size: string;
  data_hash: string;
  pos: string;
  flags: string;
};

export interface PicturePackets {
  extradataHash: string;
  step: number;
  packetHash: string;
  timingHash: string;
  frameCount: number;
  metadata: NonNullable<MediaMetadata['video']> & {
    timeBase: string;
    width: number;
    height: number;
    frameRateRatio: string;
  };
  packets: EncodedPacket[];
  access?: { path: string; frames: number[] };
}

const packetTimingFields = {
  pts: 'Video presentation timestamp (PTS)',
  dts: 'Video decode timestamp (DTS)',
  duration: 'Video packet duration',
};

export class PictureTimestampError extends MediaError {
  constructor(
    readonly timestamp: {
      field: string;
      expected: number | string;
      actual: number | string | null;
      unit?: string;
    },
    readonly frame = 0,
  ) {
    const { field, expected, actual, unit } = timestamp;
    const format = (value: number | string | null) =>
      value === null ? 'unavailable' : `${value}${unit ? ' ' + unit : ''}`;
    super(`${field}. Expected ${format(expected)}, got ${format(actual)}.`);
  }
}

function verifyStreamStartTime(
  stream: 'Video' | 'Audio',
  actual: number | null,
) {
  if (actual !== 0)
    throw new PictureTimestampError({
      field: `${stream} stream start time`,
      expected: 0,
      actual,
      unit: 'seconds',
    });
}

export function verifyDeliveryStreamTiming(
  { video, audio }: MediaMetadata,
  durationSeconds: number,
  frameCount: number,
) {
  if (video) verifyStreamStartTime('Video', video.startTimeSeconds);
  if (audio) verifyStreamStartTime('Audio', audio.startTimeSeconds);
  for (const [stream, actual, tolerance] of [
    ['Audio', audio?.durationSeconds, 0.0011],
    ['Video', video?.durationSeconds, 0.000002],
  ] as const) {
    if (actual == null || Math.abs(actual - durationSeconds) > tolerance)
      throw new PictureTimestampError(
        {
          field: `${stream} stream end time`,
          expected: durationSeconds,
          actual: actual ?? null,
          unit: 'seconds',
        },
        frameCount - 1,
      );
  }
}

function verifyPacketTiming(
  field: keyof typeof packetTimingFields,
  expected: number,
  actual: number,
  unit: string,
  frame: number,
) {
  if (actual !== expected)
    throw new PictureTimestampError(
      { field: packetTimingFields[field], expected, actual, unit },
      frame,
    );
}

export class PicturePacketBufferLimitError extends MediaError {
  constructor(cause?: unknown) {
    super(
      'The encoded picture exceeds the packet verification buffer.',
      cause === undefined ? undefined : { cause },
    );
  }
}

async function verifiedPacketScan(
  path: string,
  timeBase: string,
  details: boolean,
  accessCodec: string | undefined,
  signal?: AbortSignal,
) {
  const unit = `ticks (${timeBase} seconds per tick)`;
  const result = await scanPicturePackets(
    path,
    timeBase,
    details,
    accessCodec,
    signal,
  );
  switch (result.status) {
    case 'limit':
      throw new PicturePacketBufferLimitError();
    case 'missing':
      throw new MediaError(
        'Picture packets lack timestamps, durations, or codec initialization data.',
      );
    case 'timing':
      throw new PictureTimestampError(
        {
          field: packetTimingFields[result.field],
          expected: result.expected,
          actual: result.actual,
          unit,
        },
        result.frame,
      );
    case 'ready':
      return result;
  }
}

async function inspectPicture(
  file: string,
  details: boolean,
  includeAccess: boolean,
  signal?: AbortSignal,
) {
  return inspectProbedPicture(
    await probeMedia(resolve(file), signal),
    details,
    includeAccess,
    signal,
  );
}

async function inspectProbedPicture(
  { path, video }: MediaMetadata,
  details: boolean,
  includeAccess: boolean,
  signal?: AbortSignal,
) {
  if (
    !video?.timeBase ||
    !video.width ||
    !video.height ||
    !video.frameRateRatio
  )
    throw new MediaError(
      'Picture needs a video stream with a valid frame rate and time base.',
    );
  verifyStreamStartTime('Video', video.startTimeSeconds);
  const [n, d] = video.timeBase.split('/').map(Number) as [number, number];
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(d) || n <= 0 || d <= 0)
    throw new MediaError(`Invalid video time base '${video.timeBase}'.`);
  const result = await verifiedPacketScan(
    path,
    video.timeBase,
    details,
    includeAccess ? (video.codec ?? '') : undefined,
    signal,
  );
  if (!sameFrameRate(video.frameRateRatio, d, n * result.step))
    throw new PictureTimestampError({
      field: 'Video frame rate',
      expected: `${d}/${n * result.step}`,
      actual: video.frameRateRatio,
      unit: 'fps',
    });
  return {
    extradataHash: result.extradataHash,
    step: result.step,
    packetHash: result.packetHash,
    timingHash: result.timingHash,
    frameCount: result.frameCount,
    packets: result.packets,
    randomAccess: result.randomAccess,
    metadata: {
      ...video,
      timeBase: video.timeBase,
      width: video.width,
      height: video.height,
      frameRateRatio: video.frameRateRatio,
    },
  };
}

/** Inspect packet boundaries and codec initialization data on a constant frame grid. */
export async function inspectPicturePackets(
  file: string,
  signal?: AbortSignal,
  includeAccess = false,
): Promise<PicturePackets> {
  const { packets, randomAccess, ...picture } = await inspectPicture(
    file,
    true,
    includeAccess,
    signal,
  );
  if (!packets)
    throw new MediaError(
      'OpenCut returned an incomplete picture packet index.',
    );
  return {
    ...picture,
    packets,
    ...(randomAccess && {
      access: { path: resolve(file), frames: randomAccess },
    }),
  };
}

/** Bind encoded packet payloads and timestamps to an export without exposing packet data. */
export async function inspectEncodedPicture(
  file: string,
  signal?: AbortSignal,
) {
  return describeEncodedPicture(
    await inspectPicture(file, false, false, signal),
  );
}

/** Verify the packet stream of an already probed, pinned delivery. */
export async function inspectProbedEncodedPicture(
  media: MediaMetadata,
  signal?: AbortSignal,
) {
  return describeEncodedPicture(
    await inspectProbedPicture(media, false, false, signal),
  );
}

export function describeEncodedPicture({
  packetHash,
  timingHash,
  frameCount,
  metadata,
}: Pick<
  PicturePackets,
  'packetHash' | 'timingHash' | 'frameCount' | 'metadata'
>) {
  return { packetHash, timingHash, frameCount, metadata };
}

export function verifyMuxedPictureTiming(
  expected: PicturePackets,
  actual: PicturePackets,
) {
  if (actual.timingHash === expected.timingHash) return;
  if (actual.frameCount !== expected.frameCount)
    throw new MediaError(
      `The final delivery has ${actual.frameCount} video packets. Expected ${expected.frameCount}.`,
    );
  if (actual.metadata.timeBase !== expected.metadata.timeBase)
    throw new PictureTimestampError({
      field: 'Video packet time base',
      expected: expected.metadata.timeBase!,
      actual: actual.metadata.timeBase,
    });
  const unit = `ticks (${expected.metadata.timeBase} seconds per tick)`;
  for (const [i, packet] of expected.packets.entries()) {
    const muxed = actual.packets[i]!;
    const frame = packet.pts / expected.step;
    verifyPacketTiming('pts', packet.pts, muxed.pts, unit, frame);
    verifyPacketTiming('dts', packet.dts, muxed.dts, unit, frame);
    verifyPacketTiming(
      'duration',
      packet.duration,
      muxed.duration,
      unit,
      frame,
    );
  }
}

/** Only allow independently decodable accesses that also partition presentation order. */
export async function randomAccessFrames(
  path: string,
  picture: PicturePackets,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const file = resolve(path);
  if (picture.access?.path === file) return [...picture.access.frames];
  const scanned = await verifiedPacketScan(
    file,
    picture.metadata.timeBase,
    false,
    picture.metadata.codec ?? '',
    signal,
  );
  if (
    scanned.packetHash !== picture.packetHash ||
    scanned.timingHash !== picture.timingHash
  )
    throw new MediaError(
      'Picture packets changed during random access inspection.',
    );
  if (!scanned.randomAccess)
    throw new MediaError(
      'OpenCut returned an incomplete picture access index.',
    );
  return scanned.randomAccess;
}

export interface ReviewClipOptions {
  source: string;
  output: string;
  startSeconds: number;
  duration: number;
  sourceFrame: number;
  frameCount: number;
  frameRate: Rate;
  width: number;
  height: number;
  label: string;
  signal?: AbortSignal | undefined;
  onProgress?: ((event: RenderProgress) => void) | undefined;
}

/** Bake labels with the bundled fonts so no optional FFmpeg text filter is needed. */
export async function renderReviewClip(options: ReviewClipOptions) {
  const {
    source,
    output,
    startSeconds,
    duration,
    sourceFrame,
    frameCount,
    frameRate,
    width,
    height,
    label,
    signal,
  } = options;
  const stage = renderProgress(frameCount, options.onProgress, {
    stage: 'review-labels',
  });
  stage.start();
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const rate = frameRate.numerator / frameRate.denominator;
  const overlay = createCanvas(
    width,
    Math.max(52, Math.min(90, Math.ceil(width / 6))),
  );
  const context = overlay.getContext('2d');
  const directory = dirname(output);
  const list = output + '.ffconcat';
  const entries: string[] = [];
  const step = Math.max(1, Math.round(rate));
  for (let at = 0; at < frameCount; at += step) {
    const offset = sourceFrame + at;
    const seconds = (offset / rate).toFixed(3);
    const { png } = await rasterizeTextLayer(
      width,
      height,
      {
        content: label + '\n' + seconds + 's  |  frame ' + offset,
        fontSize: Math.max(9, Math.min(30, Math.floor(width / 19))),
        fontFamily: 'Noto Sans SC',
        color: '#ffffff',
        background: { color: '#000000cc', padding: 4 },
      },
      { x: 0, y: 0 },
      signal,
    );
    if (!png) throw new MediaError('Could not rasterize the review label.');
    const basename = 'label-' + at + '.png';
    context.clearRect(0, 0, overlay.width, overlay.height);
    const image = await loadImage(png);
    const labelScale = Math.min(1, (width - 8) / image.width);
    context.drawImage(
      image,
      4,
      4,
      image.width * labelScale,
      image.height * labelScale,
    );
    await writeFile(join(directory, basename), overlay.toBuffer('image/png'), {
      signal,
    });
    entries.push(
      "file '" + basename + "'",
      'option framerate ' + frameRate.numerator + '/' + frameRate.denominator,
      'duration ' + (Math.min(step, frameCount - at) / rate).toFixed(9),
    );
  }
  entries.push(entries.at(-3)!);
  await writeFile(list, entries.join('\n') + '\n', { signal });
  await runMediaTool(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-n',
      '-xerror',
      '-ss',
      (Math.floor(startSeconds * 1e6 + 1e-7) / 1e6).toFixed(6),
      '-i',
      source,
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      list,
      '-filter_complex_threads',
      '1',
      '-filter_complex',
      '[0:v]scale=' +
        width +
        ':' +
        height +
        ':force_original_aspect_ratio=decrease:force_divisible_by=2,' +
        'pad=' +
        width +
        ':' +
        height +
        ':(ow-iw)/2:(oh-ih)/2,setsar=1[base];' +
        '[base][1:v]overlay=0:0[v]',
      '-map',
      '[v]',
      '-map',
      '0:a:0?',
      '-frames:v',
      String(frameCount),
      '-t',
      duration.toFixed(9),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-fps_mode',
      'passthrough',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      output,
    ],
    undefined,
    600_000,
    { signal, writesFile: true, stage: 'encoding labeled review clip' },
  );
  const { video } = await probeMedia(output, signal);
  const count = await countDecodedVideo(output, signal);
  if (video?.width !== width || video.height !== height || count !== frameCount)
    throw new MediaError(
      'Review clip failed its dimensions or decoded frame-count check.',
    );
  stage.update(frameCount);
}
