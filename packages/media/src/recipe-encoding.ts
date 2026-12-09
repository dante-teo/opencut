import { sourceColorMatrix } from '@opencut/shared';
import type { MediaStream } from './probe.js';
import { recipeInputArguments } from './probe.js';

/** Preserve explicit stream tags. FFmpeg calls inferred SD color smpte170m in metadata. */
export function recipeColorSpace(video: MediaStream) {
  const { colorSpace, width, height, codec } = video;
  if (colorSpace && !['unknown', 'unspecified'].includes(colorSpace))
    return colorSpace;
  return sourceColorMatrix(null, width ?? 0, height ?? 0, codec) === 'bt709'
    ? 'bt709'
    : 'smpte170m';
}

export const recipeScaleMatrices: Readonly<Partial<Record<string, string>>> = {
  bt709: 'bt709',
  bt470bg: 'bt601',
  smpte170m: 'bt601',
  smpte240m: 'smpte240m',
  bt2020nc: 'bt2020',
};

export function supportsVideoToolboxInput(video: MediaStream) {
  return (
    !video.hasAlpha &&
    ['yuv420p', 'nv12'].includes(video.pixelFormat ?? '') &&
    (!video.colorRange || ['unknown', 'tv'].includes(video.colorRange)) &&
    !['smpte2084', 'arib-std-b67'].includes(video.colorTransfer ?? '') &&
    (!video.fieldOrder || ['unknown', 'progressive'].includes(video.fieldOrder))
  );
}

export function recipeAudioInput(
  path: string,
  audio: MediaStream | null,
  origin: number,
  end: number | null,
) {
  if (!audio) return [];
  return [
    ...recipeInputArguments(),
    '-itsoffset',
    (-origin).toFixed(6),
    '-i',
    path,
    '-map',
    `1:${audio.index}`,
    '-c:a',
    'pcm_f32le',
    '-threads:a',
    '1',
    ...(end === null ? [] : ['-af', `atrim=end=${end.toFixed(6)}`]),
  ];
}

export function losslessRecipeOutput(
  scale: number,
  colors: string[],
  packetFilter: string,
  threads = '1',
  sliceThreads = false,
) {
  return [
    '-enc_time_base:v',
    `1:${scale}`,
    '-fps_mode',
    'passthrough',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'zerolatency',
    '-qp',
    '0',
    '-threads:v',
    threads,
    ...(sliceThreads ? ['-thread_type:v', 'slice'] : []),
    '-pix_fmt',
    'yuv420p',
    ...colors,
    '-bsf:v',
    packetFilter,
    '-video_track_timescale',
    String(scale),
    '-movie_timescale',
    String(scale),
    '-movflags',
    '+write_colr',
    '-use_editlist',
    '1',
    '-avoid_negative_ts',
    'disabled',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-n',
  ];
}
