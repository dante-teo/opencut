import { release } from 'node:os';
import { fileURLToPath } from 'node:url';
import { MediaError } from './process.js';
import { recipeInputArguments } from './probe.js';
import type { MediaMetadata } from './probe.js';
import { nativeRecipeFingerprint, runRecipeProcess } from './recipe-process.js';
import {
  recipeColorSpace,
  recipeScaleMatrices,
  losslessRecipeOutput,
  recipeAudioInput,
  supportsVideoToolboxInput,
} from './recipe-encoding.js';
import type { RecipeProcessLimits } from './recipe-process.js';

export const interpolationBackendId = 'videotoolbox-interpolation-v3';
/** The worker writes the kind and two input timestamps as signed 64-bit words. */
export const interpolationSampleBytes = 24;
export const interpolationSamplePath = (output: string) => `${output}.samples`;
const interpolationAlgorithms = {
  'low-latency': 'videotoolbox-low-latency-nv12-midpoint',
  offline: 'videotoolbox-frame-rate-conversion-revision-1-quality-rgba-half',
} as const;

const worker = fileURLToPath(new URL('./video-interpolate', import.meta.url));

export async function interpolationBackendVersion(
  backend: InterpolationPlan['backend'],
  signal: AbortSignal,
) {
  const offline = backend === 'offline';
  if (
    process.platform !== 'darwin' ||
    process.arch !== 'arm64' ||
    Number(release().split('.')[0]) < (offline ? 24 : 25)
  )
    throw new MediaError(
      `VideoToolbox ${backend} interpolation requires Apple Silicon and macOS ${offline ? '15.4' : '26'} or later. Run opencut system inspect --json.`,
    );
  return nativeRecipeFingerprint(
    worker,
    interpolationAlgorithms[backend],
    'interpolation',
    signal,
  );
}

export interface InterpolationPlan {
  numerator: number;
  denominator: number;
  backend: keyof typeof interpolationAlgorithms;
  sceneThreshold: number;
  sceneCuts: number[];
  speed: number;
  timing: ReturnType<typeof interpolationTiming>;
  videoStartSeconds: number;
  originShiftSeconds: number;
  preserveAudio: boolean;
}

export async function runInterpolation(
  input: MediaMetadata,
  plan: InterpolationPlan,
  output: string,
  limits: RecipeProcessLimits,
  signal: AbortSignal,
  onTime: (seconds: number) => void,
) {
  const video = input.video!;
  const audio = plan.preserveAudio ? input.audio : null;
  const origin = (input.startTimeSeconds ?? 0) + plan.originShiftSeconds;
  if (input.hasAudio && video.durationSeconds === null)
    throw new MediaError(
      'AI interpolation needs a declared video stream duration when audio is present. Remux to MOV with explicit stream timing.',
    );
  if (!supportsVideoToolboxInput(video))
    throw new MediaError(
      'VideoToolbox interpolation requires progressive, 8-bit, video-range SDR 4:2:0 input.',
    );
  const rotation = Math.abs(video.rotation ?? 0);
  if (rotation % 90 !== 0)
    throw new MediaError(
      'AI interpolation requires a right-angle display rotation.',
    );
  const rotated = rotation % 180 === 90;
  const width = (rotated ? video.height : video.width)!;
  const height = (rotated ? video.width : video.height)!;
  if (limits.maxBufferedFrames < 3)
    throw new MediaError(
      'AI interpolation requires a buffer limit of at least 3 frames.',
    );

  const { numerator, denominator, timing } = plan;
  const { scale, frame, duration, frameCount } = timing;
  const last = frameCount - 1;
  const lastDuration = duration - last * frame;
  const offset = Math.round(plan.videoStartSeconds * scale);
  const sar = video.sampleAspectRatio ?? 1;
  const offline = plan.backend === 'offline';
  const rawFormat = offline ? 'rgba' : 'nv12';
  const colorSpace = recipeColorSpace(video);
  const matrix =
    colorSpace === 'bt601' ? 'bt601' : recipeScaleMatrices[colorSpace];
  if (offline && !matrix)
    throw new MediaError(
      'Offline interpolation cannot round-trip this SDR color matrix. Convert to BT.709 or explicitly select fast.',
    );
  const colorOptions = [
    '-color_range',
    'tv',
    ...(
      [
        [
          '-colorspace',
          offline
            ? colorSpace === 'bt601'
              ? 'smpte170m'
              : colorSpace
            : video.colorSpace,
        ],
        ['-color_primaries', video.colorPrimaries],
        ['-color_trc', video.colorTransfer],
        ['-chroma_sample_location', video.chromaLocation],
      ] as const
    ).flatMap(([flag, value]) =>
      value && value !== 'unknown' && value !== 'unspecified'
        ? [flag, value]
        : [],
    ),
  ];
  const decode = [
    ...recipeInputArguments(),
    '-i',
    input.path,
    '-map',
    `0:${video.index}`,
    '-vf',
    [
      'format=yuv420p,setpts=PTS-STARTPTS,settb=AVTB,scdet',
      "metadata=mode=print:key=lavfi.scd.score:file='pipe\\:3':direct=1",
      ...(offline
        ? [
            `scale=in_range=tv:out_range=pc:in_color_matrix=${matrix}:flags=accurate_rnd+full_chroma_int`,
          ]
        : []),
      `format=${rawFormat}`,
    ].join(','),
    '-fps_mode',
    'passthrough',
    '-threads:v',
    '1',
    '-pix_fmt',
    rawFormat,
    '-f',
    'rawvideo',
    'pipe:1',
  ];
  const audioEnd =
    audio?.durationSeconds != null
      ? (audio.startTimeSeconds ?? origin) - origin + audio.durationSeconds
      : null;
  const encode = [
    '-copyts',
    // Rawvideo carries no tags. Set its range and matrix before conversion.
    ...(!offline ? colorOptions : []),
    '-f',
    'rawvideo',
    '-pixel_format',
    rawFormat,
    '-video_size',
    `${width}x${height}`,
    '-framerate',
    `${numerator}/${denominator}`,
    '-i',
    'pipe:0',
    ...recipeAudioInput(input.path, audio, origin, audioEnd),
    '-map',
    '0:v:0',
    '-vf',
    [
      ...(offline
        ? [
            `scale=in_range=pc:out_range=tv:out_color_matrix=${matrix}:flags=accurate_rnd+full_chroma_int`,
            'format=yuv420p',
          ]
        : []),
      `settb=1/${scale},setpts=PTS+${offset},setsar=${rotated ? 1 / sar : sar}:max=100000`,
    ].join(','),
    ...losslessRecipeOutput(
      scale,
      colorOptions,
      `setts=duration='if(eq(N,${last}),${lastDuration},${frame})'`,
    ),
    output,
  ];
  const native = [
    String(width),
    String(height),
    offline ? '1' : '0',
    String(scale),
    String(frame),
    String(duration),
    String(plan.speed),
    String(plan.sceneThreshold),
    JSON.stringify(plan.sceneCuts),
    interpolationSamplePath(output),
  ];
  await runRecipeProcess(
    {
      label: 'AI interpolation',
      decoder: decode,
      worker: { executable: worker, args: native },
      encoder: encode,
    },
    limits,
    signal,
    onTime,
  );
}

export function interpolationTiming(
  numerator: number,
  denominator: number,
  seconds: number,
) {
  // Use an integer number of clock ticks per frame and retain microsecond
  // resolution for delayed starts and a partial final frame.
  const scale = numerator * Math.floor(1_000_000 / numerator);
  const frame = (scale / numerator) * denominator;
  const duration = Math.round(seconds * scale);
  if (!Number.isSafeInteger(duration) || duration < 1)
    throw new MediaError('AI interpolation output duration is out of range.');
  return { scale, frame, duration, frameCount: Math.ceil(duration / frame) };
}
