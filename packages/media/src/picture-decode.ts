import type { SourceWindow } from '@opencut/shared';
import { visualGeometry } from '@opencut/shared';
import { nativeKernels } from './native-kernels.js';
import { useRustPicture } from './picture-backend.js';
import { sourceWindowFilter } from './source-window.js';
import { indexedSeekArgs } from './video-filter.js';
import type { MediaStream } from './probe.js';
import type { VisualTimelineClip } from './render.js';

type ScheduleDecode = ReturnType<typeof nativeKernels>['pictureDecodeSchedule'];

export const schedulePictureDecode: ScheduleDecode = (request) => {
  if (useRustPicture()) return nativeKernels().pictureDecodeSchedule(request);
  const {
    clock: { numerator, denominator },
    timelineStart,
    layerStart,
    layerFrames,
    sourceStart,
    still,
    canSeek,
    retiming,
  } = request;
  const clipOffset = layerStart - timelineStart;
  const sourceFirst = sourceStart + clipOffset;
  const frameSampling = (indexed = false) =>
    `fps=${numerator}/${denominator}${indexed ? '' : ':start_time=0'}:round=${retiming ? 'near' : 'up'}:eof_action=pass,tpad=stop_mode=clone:stop=1`;
  if (still)
    return { sequential: 'trim=end_frame=1', seekSeconds: 0, sourceFirst };
  if (retiming) {
    // Two nanoseconds cover PTS rounding and truncation of the source origin.
    const frameNs = `(1000000000*${denominator}/${numerator})`;
    const origin = retiming.localSourceOriginNs ?? retiming.sourceOriginNs;
    const start =
      retiming.localSourceOriginNs === undefined ? timelineStart : 0;
    const sequential =
      'setpts=PTS-STARTPTS,settb=1/1000000000,' +
      `setpts=(ceil((PTS-(${origin})-2)*${retiming.denominator}/${retiming.numerator}/${frameNs})-${start})*${frameNs},` +
      `${frameSampling()},trim=start_frame=${clipOffset}:end_frame=${clipOffset + layerFrames}`;
    return { sequential, seekSeconds: 0, sourceFirst };
  }
  const seekFrame = canSeek
    ? Math.max(0, sourceFirst - Math.ceil((2 * numerator) / denominator))
    : 0;
  const sourceEnd = sourceFirst + layerFrames;
  return {
    sequential: `setpts=PTS-STARTPTS,${frameSampling()},trim=start_frame=${sourceFirst}:end_frame=${sourceEnd}`,
    ...(seekFrame > 0 && {
      indexed: `${frameSampling(true)},trim=start_pts=${sourceFirst}:end_pts=${sourceEnd}`,
    }),
    seekSeconds: (seekFrame * denominator) / numerator,
    sourceFirst,
  };
};

export interface PictureDecoderInput {
  path: string;
  stream: number;
  width: number;
  height: number;
  aspect: number;
  matrix: string;
  window?: SourceWindow;
  visibleRegion?: SourceWindow;
  /** Project-frame sampling and range filters. Still images need neither. */
  sampling?: {
    filter: string;
    seek?: { seconds: number; fallbackFilter: string };
  };
}

export function rawPictureDecoder(source: PictureDecoderInput, frames: number) {
  const { path, stream, width, height, matrix, sampling } = source;
  if (useRustPicture()) {
    return {
      ...nativeKernels().rawPictureDecoder({
        path,
        stream,
        width,
        height,
        matrix,
        window: source.visibleRegion ?? source.window,
        windowBeforeRgb: !!source.visibleRegion,
        filter: sampling?.filter,
        seek: sampling?.seek ? indexedSeekArgs(sampling.seek.seconds) : [],
        frames,
      }),
      still: !sampling,
      aspect: source.aspect,
    };
  }
  const limit = Math.min(
    1,
    8192 / width,
    8192 / height,
    Math.sqrt((3840 * 2160) / (width * height)),
  );
  const decodeWidth = Math.max(1, Math.floor(width * limit));
  const decodeHeight = Math.max(1, Math.floor(height * limit));
  const filters = [
    sampling?.filter,
    sampling?.seek ? 'setpts=PTS-STARTPTS' : undefined,
    source.window && sourceWindowFilter(source.window, matrix),
    `scale=${decodeWidth}:${decodeHeight}:in_color_matrix=${matrix}`,
    'format=rgba',
  ];
  return {
    width: decodeWidth,
    height: decodeHeight,
    still: !sampling,
    aspect: source.aspect,
    args: [
      '-threads',
      '1',
      ...(sampling?.seek
        ? ['-copyts', ...indexedSeekArgs(sampling.seek.seconds)]
        : []),
      '-i',
      path,
      '-map',
      `0:${stream}`,
      '-vf',
      filters.filter(Boolean).join(','),
      '-frames:v',
      String(sampling ? frames : 1),
      '-an',
      '-fps_mode',
      'passthrough',
      '-threads',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
  };
}

export function visiblePictureRegion(
  video: MediaStream | null | undefined,
  clip: Extract<VisualTimelineClip, { path: string }>,
  width: number,
  height: number,
) {
  if (
    !useRustPicture() ||
    !video?.width ||
    !video.height ||
    !clip.crop ||
    clip.sourceWindow ||
    clip.freezeFrame ||
    clip.animation ||
    clip.grade ||
    (clip.opacity ?? 1) !== 1
  )
    return;
  return (
    nativeKernels().visibleSourceRegion({
      sourceWidth: video.width,
      sourceHeight: video.height,
      canvasWidth: width,
      canvasHeight: height,
      pixelFormat: video.pixelFormat ?? '',
      sourceRotation: video.rotation ?? 0,
      sampleAspectRatio: video.sampleAspectRatio ?? 1,
      placement: visualGeometry(width, height, video.width, video.height, clip),
    }) ?? undefined
  );
}
