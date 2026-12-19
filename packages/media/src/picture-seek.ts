import { quietFfmpeg, checkRenderSignal, runMediaTool } from './process.js';
import { indexedSeekArgs } from './video-filter.js';
import {
  schedulePictureDecode,
  type PictureDecoderInput,
} from './picture-decode.js';

async function firstPictureTimestamp(
  path: string,
  stream: number,
  seekSeconds: number,
  signal?: AbortSignal,
) {
  try {
    const result = await runMediaTool(
      'ffmpeg',
      [
        ...quietFfmpeg,
        '-xerror',
        '-copyts',
        '-threads',
        '1',
        ...indexedSeekArgs(seekSeconds),
        '-i',
        path,
        '-map',
        `0:${stream}`,
        '-filter_threads',
        '1',
        '-vf',
        'scale=2:2,format=yuv420p',
        '-frames:v',
        '1',
        '-c:v',
        'rawvideo',
        '-threads',
        '1',
        '-fps_mode',
        'passthrough',
        '-enc_time_base:v',
        'demux',
        '-avoid_negative_ts',
        'disabled',
        '-f',
        'framecrc',
        'pipe:1',
      ],
      undefined,
      undefined,
      { signal },
    );
    const output = result.toString();
    const timeBase = /^#tb 0: ([1-9]\d*)\/([1-9]\d*)$/m.exec(output);
    const frame = /^0,\s*-?\d+,\s*(-?\d+),/m.exec(output);
    if (timeBase && frame)
      return {
        pts: BigInt(frame[1]!),
        numerator: BigInt(timeBase[1]!),
        denominator: BigInt(timeBase[2]!),
      };
  } catch {
    checkRenderSignal(signal);
  }
}

type DecodeWindow = Parameters<typeof schedulePictureDecode>[0];
type Sampling = NonNullable<PictureDecoderInput['sampling']>;

export function createPictureSampler(
  policy: 'verify' | 'late-cuts' | 'sequential',
  signal?: AbortSignal,
) {
  const probes = new Map<string, ReturnType<typeof firstPictureTimestamp>>();
  function probe(path: string, stream: number, seek: number) {
    const key = JSON.stringify([path, stream, seek]);
    let timestamp = probes.get(key);
    if (!timestamp) {
      timestamp = firstPictureTimestamp(path, stream, seek, signal);
      probes.set(key, timestamp);
    }
    return timestamp;
  }
  return async (
    path: string,
    stream: number,
    window: DecodeWindow,
    directSeek: boolean,
  ): Promise<Sampling> => {
    const { sequential, indexed, seekSeconds, sourceFirst } =
      schedulePictureDecode(window);
    const fallback = { filter: sequential };
    if (indexed === undefined) return fallback;
    const rate = window.clock;
    const verify =
      policy === 'verify' ||
      (policy === 'late-cuts' &&
        sourceFirst * rate.denominator >= 10 * rate.numerator);
    const candidate = {
      filter: indexed,
      seek: { seconds: seekSeconds, fallbackFilter: sequential },
    };
    if (!verify) return directSeek ? candidate : fallback;
    checkRenderSignal(signal);
    if ((await probe(path, stream, 0))?.pts !== 0n) return fallback;
    const first = await probe(path, stream, seekSeconds);
    if (!first || first.pts <= 0n) return fallback;
    const beforeTarget =
      first.pts * first.numerator * BigInt(rate.numerator) <=
      BigInt(sourceFirst - 1) * BigInt(rate.denominator) * first.denominator;
    return beforeTarget ? candidate : fallback;
  };
}
