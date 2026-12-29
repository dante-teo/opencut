import { lstat, rename, rm } from 'node:fs/promises';
import { availableParallelism, release } from 'node:os';
import { fileURLToPath } from 'node:url';
import { swiftVRCanvas, swiftVRWorker } from './swiftvr.js';
import { interpolationTiming } from './interpolate.js';
import { auditSuperResolution } from './media-engine.js';
import { recipeInputArguments, videoSourceDuration } from './probe.js';
import type { MediaMetadata, MediaStream } from './probe.js';
import { failMedia } from './process.js';
import { nativeRecipeFingerprint, runRecipeProcess } from './recipe-process.js';
import {
  recipeColorSpace,
  recipeScaleMatrices,
  losslessRecipeOutput,
  recipeAudioInput,
  supportsVideoToolboxInput,
} from './recipe-encoding.js';
import type { RecipeProcessLimits } from './recipe-process.js';

export const enhancementBackendId = 'videotoolbox-enhancement-v4';
const enhancementCacheVersion = `${enhancementBackendId}:encoder-v2`;

const worker = fileURLToPath(new URL('./video-enhance', import.meta.url));

type Enhancement =
  | {
      type: 'superResolution';
      backend?: 'swiftvr' | 'videotoolbox' | undefined;
      quality: 'fast' | 'quality' | 'maximum';
      width: number;
      height: number;
    }
  | { type: 'denoise'; strength: 'light' | 'medium' | 'strong' };

export async function enhancementBackendVersion(signal: AbortSignal) {
  if (
    process.platform !== 'darwin' ||
    process.arch !== 'arm64' ||
    Number(release().split('.')[0]) < 25
  )
    failMedia(
      'AI enhancement requires Apple Silicon and macOS 26 or later. Run opencut system inspect --json.',
    );
  return nativeRecipeFingerprint(
    worker,
    enhancementCacheVersion,
    'enhancement',
    signal,
  );
}

function enhancementTiming(input: MediaMetadata) {
  const video = input.video!;
  const ratio = video.nominalFrameRateRatio ?? video.frameRateRatio;
  const [numerator, denominator] = ratio?.split('/').map(Number) ?? [];
  const [tickNumerator, tickDenominator] =
    video.timeBase?.split('/').map(Number) ?? [];
  const seconds = videoSourceDuration(input);
  if (
    !numerator ||
    !denominator ||
    !Number.isSafeInteger(numerator) ||
    !Number.isSafeInteger(denominator) ||
    numerator > 1_000_000 ||
    !tickNumerator ||
    !tickDenominator ||
    numerator / denominator < 1 ||
    numerator / denominator > 120 ||
    !seconds ||
    (input.hasAudio && video.durationSeconds === null)
  )
    failMedia(
      'AI enhancement needs a timed video stream at 1–120 fps. Remux to MOV with explicit stream timing.',
    );
  const { scale, frame, duration, frameCount } = interpolationTiming(
    numerator,
    denominator,
    seconds,
  );
  const tolerance = Math.min(
    (tickNumerator / tickDenominator) * 1_000_000 + 1,
    2001,
  );
  const count =
    video.frameCount && Math.abs(video.frameCount - frameCount) <= 1
      ? video.frameCount
      : Math.ceil((duration - (tolerance * scale) / 1_000_000) / frame);
  const lastDuration = duration - (count - 1) * frame;
  if (
    count < 1 ||
    !Number.isSafeInteger(count) ||
    lastDuration < 1 ||
    lastDuration > frame + (tolerance * scale) / 1_000_000
  )
    failMedia('AI enhancement could not determine the video packet timing.');
  return {
    ratio: ratio!,
    scale,
    frame,
    duration,
    count,
    lastDuration,
    tolerance,
  };
}

function clock(input: MediaMetadata) {
  const start = input.startTimeSeconds ?? 0;
  const video = input.video?.startTimeSeconds ?? start;
  const audio = input.audio ? (input.audio.startTimeSeconds ?? start) : null;
  const origin = Math.min(video, audio ?? video);
  return {
    origin,
    videoOffset: video - origin,
    audioOffset: audio === null ? null : audio - origin,
  };
}

const colorFields = {
  colorSpace: 'colorspace',
  colorPrimaries: 'color_primaries',
  colorTransfer: 'color_trc',
} as const;

type ColorField = keyof typeof colorFields;

function enhancementColorTags(
  video: MediaStream,
  colorSpace = recipeColorSpace(video),
) {
  return (Object.keys(colorFields) as ColorField[]).flatMap((field) => {
    const value = field === 'colorSpace' ? colorSpace : video[field];
    return value && !['unknown', 'unspecified'].includes(value)
      ? [{ field, value }]
      : [];
  });
}

export async function runEnhancement(
  input: MediaMetadata,
  operation: Enhancement,
  output: string,
  limits: RecipeProcessLimits,
  signal: AbortSignal,
  onTime: (seconds: number) => void,
  protectDetail = false,
) {
  const started = performance.now();
  const video = input.video!;
  if (
    !supportsVideoToolboxInput(video) ||
    video.hasHdrMetadata ||
    (video.sampleAspectRatio ?? 1) !== 1
  )
    failMedia(
      'AI enhancement requires progressive, square-pixel, 8-bit, video-range SDR 4:2:0. HDR and alpha are unsupported.',
    );

  const rotation = Math.abs(video.rotation ?? 0);
  if (rotation % 90 !== 0)
    failMedia('AI enhancement requires right-angle display rotation.');
  const rotated = rotation % 180 === 90;
  const width = (rotated ? video.height : video.width)!;
  const height = (rotated ? video.width : video.height)!;
  const upscale = operation.type === 'superResolution';
  const audit = upscale && protectDetail;
  const cuts = output + '.cuts';
  const graph = output + '.filter';
  const fallback = output + '.fallback.mov';
  const swift = upscale && operation.backend === 'swiftvr';
  const offline = swift || (upscale && operation.quality !== 'fast');
  if (swift && limits.maxBufferedFrames < 32)
    failMedia('SwiftVR requires a buffer limit of at least 32 frames.');
  const offlineVideoToolbox = offline && !swift;
  const portrait = offlineVideoToolbox && width < height;
  const targetWidth = upscale ? operation.width : width;
  const targetHeight = upscale ? operation.height : height;
  const nativeWidth = portrait ? height : width;
  const nativeHeight = portrait ? width : height;
  const nativeScale = offline
    ? 4
    : operation.type === 'denoise'
      ? 1
      : targetWidth <= width * 1.5 && width % 4 === 0 && height % 4 === 0
        ? 1.5
        : 2;
  if (offlineVideoToolbox && (nativeWidth > 1920 || nativeHeight > 1080))
    failMedia(
      'Offline VideoToolbox super-resolution supports inputs up to 1920×1080 or 1080×1920.',
    );
  const { width: rawWidth, height: rawHeight } = swift
    ? swiftVRCanvas(width, height, targetWidth, targetHeight)
    : { width: nativeWidth * nativeScale, height: nativeHeight * nativeScale };

  const colorSpace = recipeColorSpace(video);
  const matrix = recipeScaleMatrices[colorSpace];
  if (offline && !matrix)
    failMedia(
      'Offline super-resolution cannot round-trip the source color matrix.',
    );
  const { ratio, scale, frame, count, lastDuration, tolerance } =
    enhancementTiming(input);
  const timingArgs = [count, scale, frame, tolerance].map(String);
  const cutArgs = audit ? [cuts] : [];
  const { origin, videoOffset, audioOffset } = clock(input);
  const offset = Math.round(videoOffset * scale);
  const audio = input.audio;
  const audioEnd =
    audioOffset !== null && audio?.durationSeconds != null
      ? audioOffset + audio.durationSeconds
      : null;
  const rawFormat = swift ? 'rgb24' : offline ? 'rgba' : 'nv12';
  const inputSize = swift ? `${rawWidth}:${rawHeight}:` : '';
  const rgbFlags = swift ? 'bilinear+' : '';
  const decodeFilters = [
    'format=yuv420p',
    'setpts=PTS-STARTPTS',
    'settb=AVTB',
    'scdet',
    "metadata=mode=print:key=lavfi.scd.score:file='pipe\\:3':direct=1",
    ...(portrait ? ['transpose=clock'] : []),
    ...(offline
      ? [
          `scale=${inputSize}in_range=tv:out_range=pc:in_color_matrix=${matrix}:flags=${rgbFlags}accurate_rnd+full_chroma_int`,
        ]
      : []),
    `format=${rawFormat}`,
  ];
  const filterWidth = portrait ? targetHeight : targetWidth;
  const filterHeight = portrait ? targetWidth : targetHeight;
  const tags = enhancementColorTags(video, colorSpace);
  const colorParameters = [
    'range=tv',
    ...tags.map(({ field, value }) => `${colorFields[field]}=${value}`),
  ];
  const encodeFilters = [
    ...(upscale
      ? [
          `scale=${filterWidth}:${filterHeight}:flags=lanczos+accurate_rnd${offline ? `:in_range=pc:out_range=tv:out_color_matrix=${matrix}` : ''}`,
        ]
      : []),
    'format=yuv420p',
    ...(portrait ? ['transpose=cclock'] : []),
    'setsar=1',
    `setparams=${colorParameters.join(':')}`,
    `settb=1/${scale}`,
    `setpts=PTS+${offset}`,
  ];
  const encodeThreads = String(Math.min(4, availableParallelism()));
  const colors = [
    '-color_range',
    'tv',
    ...tags.flatMap(({ field, value }) => [`-${colorFields[field]}`, value]),
  ];
  const pictureOutput = losslessRecipeOutput(
    scale,
    colors,
    `h264_metadata=video_full_range_flag=0,setts=duration='if(eq(N,${count - 1}),${lastDuration},${frame})'`,
    encodeThreads,
    true,
  );
  const remainingTime = () => {
    const timeoutMs = Math.ceil(
      limits.timeoutMs - (performance.now() - started),
    );
    if (timeoutMs <= 0) failMedia('Recipe step exceeded its time limit.');
    return timeoutMs;
  };
  try {
    await runRecipeProcess(
      {
        label: 'AI enhancement',
        decoder: [
          ...recipeInputArguments(),
          '-i',
          input.path,
          '-map',
          `0:${video.index}`,
          '-vf',
          decodeFilters.join(','),
          '-fps_mode',
          'passthrough',
          '-threads:v',
          '1',
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        worker: swift
          ? swiftVRWorker(rawWidth, rawHeight, ...timingArgs, ...cutArgs)
          : {
              executable: worker,
              args: [
                offline
                  ? 'video'
                  : operation.type === 'denoise'
                    ? 'noise'
                    : 'fast',
                String(nativeWidth),
                String(nativeHeight),
                String(nativeScale),
                ...timingArgs,
                String(
                  operation.type === 'denoise'
                    ? { light: 0.25, medium: 0.5, strong: 0.75 }[
                        operation.strength
                      ]
                    : 0,
                ),
                String(limits.maxBufferedFrames),
                ...cutArgs,
              ],
            },
        encoder: [
          '-copyts',
          ...(!offline ? colors : []),
          '-max_pixels',
          String(Math.max(limits.maxPixels, rawWidth * rawHeight)),
          '-f',
          'rawvideo',
          '-pixel_format',
          rawFormat,
          '-video_size',
          `${rawWidth}x${rawHeight}`,
          '-framerate',
          ratio,
          '-i',
          'pipe:0',
          ...recipeAudioInput(input.path, audio, origin, audioEnd),
          '-map',
          '0:v:0',
          '-filter_threads',
          encodeThreads,
          '-vf',
          encodeFilters.join(','),
          ...pictureOutput,
          output,
        ],
      },
      limits,
      signal,
      onTime,
    );
    if (!audit) return 0;

    const fallbackShots = await auditSuperResolution(
      {
        source: input.path,
        candidate: output,
        cuts,
        graph,
        sourceStream: video.index,
        sourceWidth: width,
        sourceHeight: height,
        width: targetWidth,
        height: targetHeight,
        frames: count,
        timeScale: scale,
        frameTicks: frame,
        videoOffsetTicks: offset,
        inputArgs: recipeInputArguments(),
      },
      signal,
      remainingTime(),
    );
    if (!swift && fallbackShots > 0) {
      const maxTemporaryBytes =
        limits.maxTemporaryBytes - (await lstat(output)).size;
      if (maxTemporaryBytes <= 0)
        failMedia(
          'Super-resolution fallback exceeded the temporary file limit.',
        );
      await runRecipeProcess(
        [
          '-copyts',
          ...recipeInputArguments(),
          '-i',
          input.path,
          ...recipeInputArguments(),
          '-i',
          output,
          '-/filter_complex',
          graph,
          '-map',
          '[picture]',
          '-map',
          '1:a:0?',
          '-c:a',
          'copy',
          ...pictureOutput,
          fallback,
        ],
        { ...limits, maxTemporaryBytes, timeoutMs: remainingTime() },
        signal,
        () => {},
      );
      await rename(fallback, output);
    }
    return fallbackShots;
  } finally {
    if (audit)
      await Promise.all(
        [cuts, graph, fallback].map((path) => rm(path, { force: true })),
      );
  }
}

export function validateEnhancementOutput(
  input: MediaMetadata,
  output: MediaMetadata,
) {
  if (
    output.video?.colorRange !== 'tv' ||
    enhancementColorTags(input.video!).some(
      ({ field, value }) => output.video?.[field] !== value,
    )
  )
    failMedia(
      'AI enhancement output did not preserve the expected SDR color tags.',
    );
  const { scale, duration, count } = enhancementTiming(input);
  const sourceClock = clock(input);
  const resultClock = clock(output);
  const sourceAudio = input.audio;
  const resultAudio = output.audio;
  if (
    output.video?.frameCount !== count ||
    Math.abs((output.video.durationSeconds ?? 0) - duration / scale) >
      0.000003 ||
    Math.abs(resultClock.videoOffset - sourceClock.videoOffset) > 0.000003 ||
    (sourceClock.audioOffset !== null &&
      (resultClock.audioOffset === null ||
        Math.abs(resultClock.audioOffset - sourceClock.audioOffset) > 0.001)) ||
    (sourceAudio?.durationSeconds != null &&
      Math.abs(
        (resultAudio?.durationSeconds ?? 0) - sourceAudio.durationSeconds,
      ) > 0.001)
  )
    failMedia(
      'AI enhancement output did not preserve picture or audio timing.',
    );
}

export async function upscaleFrameBatch(
  directory: string,
  extension: string,
  width: number,
  height: number,
  count: number,
  signal: AbortSignal,
) {
  const portrait = width < height;
  if (portrait) [width, height] = [height, width];
  const prefix = directory.replaceAll('%', '%%') + '/';
  const limits = {
    maxTemporaryBytes: 64 * 1024 ** 2,
    maxNativeBytes: 2 * 1024 ** 3,
    maxBufferedFrames: 16,
    maxPixels: 3840 * 2160,
    timeoutMs: 120_000,
  };
  await runRecipeProcess(
    {
      label: 'Frame super-resolution',
      decoder: [
        '-f',
        'image2',
        '-framerate',
        '25',
        '-start_number',
        '0',
        '-i',
        prefix + 'source%d' + extension,
        '-vf',
        [
          'scale=in_range=pc:out_range=tv:out_color_matrix=bt709',
          ...(portrait ? ['transpose=clock'] : []),
          'format=nv12',
        ].join(','),
        '-threads:v',
        '1',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      worker: {
        executable: worker,
        args: ['images', String(width), String(height), String(count)],
      },
      encoder: [
        '-f',
        'rawvideo',
        '-pixel_format',
        'nv12',
        '-video_size',
        `${width * 2}x${height * 2}`,
        '-framerate',
        '25',
        '-i',
        'pipe:0',
        '-vf',
        (portrait ? 'transpose=cclock,' : '') +
          'scale=in_range=tv:out_range=pc:in_color_matrix=bt709,format=rgb24',
        '-threads:v',
        '2',
        '-compression_level',
        '3',
        '-start_number',
        '0',
        prefix + 'result%d.png',
      ],
    },
    limits,
    signal,
    () => {},
  );
}
