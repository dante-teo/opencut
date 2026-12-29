import type { CommandOptions } from './commands.js';
import type { VideoRenderOptions } from '@opencut/core/video';
import {
  renderCodecs,
  renderEncoders,
  renderQualities,
  renderResolutions,
} from '@opencut/media/render-options';
import type { RenderQuality } from '@opencut/media/render-options';
import { positiveIntegerOption, stringOptions, failUsage } from './usage.js';

export const renderOptionTypes = {
  ...stringOptions([
    'quality',
    'resolution',
    'width',
    'height',
    'fps',
    'codec',
    'encoder',
    'video-bitrate',
    'keyframe-interval',
    'audio-bitrate',
    'audio-rate',
    'audio-channels',
  ]),
  overwrite: { type: 'boolean' },
  'no-subtitles': { type: 'boolean' },
} as const;

const qualityFlag = `--quality <${renderQualities.join('|')}>`;
export const qualityOption = `[${qualityFlag}]`;

export function parseRenderQuality(
  value: string | undefined,
  fallback: RenderQuality,
) {
  if (value === undefined) return fallback;
  const quality = renderQualities.find((profile) => profile === value);
  if (!quality) failUsage('--quality must be fast, quality or maximum.');
  return quality;
}

export function renderOptionHelp(batch: boolean) {
  const source = batch ? '' : 'source|';
  return `  ${qualityFlag} --resolution <${source}${renderResolutions.join('|')}>
  --width <pixels> --height <pixels> --fps <n|n/d> --codec <${renderCodecs.join('|')}>
  --encoder <${renderEncoders.join('|')}>
  --keyframe-interval <frames> --video-bitrate <${source}kbps> --audio-bitrate <kbps> --audio-rate <44100|48000>
  --audio-channels <1|2> --no-subtitles${batch ? '' : ' --overwrite'}`;
}

export function parseFrameRateOption(flag: string, value: string) {
  if (!/^\d+(?:\/\d+)?$/.test(value))
    failUsage(`--${flag} must be an integer or fraction such as 30000/1001.`);
  const [numerator, denominator = 1] = value.split('/').map(Number);
  if (
    numerator === undefined ||
    [numerator, denominator].some((n) => !Number.isSafeInteger(n) || n <= 0)
  )
    failUsage(`--${flag} requires positive safe integers.`);
  return { numerator, denominator };
}

export function parseRenderControls(
  values: Pick<CommandOptions, keyof typeof renderOptionTypes>,
  allowSource = false,
): VideoRenderOptions {
  function choice<T extends string | number>(
    key: string,
    value: string | number | undefined,
    allowed: readonly T[],
  ) {
    if (value === undefined) return undefined;
    const match = allowed.find((option) => option === value);
    if (match === undefined)
      failUsage(`--${key} must be one of: ${allowed.join(', ')}.`);
    return match;
  }
  const width = positiveIntegerOption(values, 'width');
  const height = positiveIntegerOption(values, 'height');
  if ((width === undefined) !== (height === undefined))
    failUsage('Specify both --width and --height.');
  const { quality, resolution, codec } = values;
  const match = {
    resolution: allowSource && resolution === 'source',
    bitrate: allowSource && values['video-bitrate'] === 'source',
  };
  if (match.resolution && width !== undefined)
    failUsage(
      '--resolution source cannot be combined with --width and --height.',
    );
  return {
    quality: parseRenderQuality(quality, 'quality'),
    ...((match.resolution || match.bitrate) && { sourceMatch: match }),
    resolution: match.resolution
      ? undefined
      : choice('resolution', resolution, renderResolutions),
    codec: choice('codec', codec, renderCodecs),
    encoder: choice('encoder', values.encoder, renderEncoders),
    outputSize:
      width !== undefined && height !== undefined
        ? { width, height }
        : undefined,
    outputFrameRate:
      values.fps === undefined
        ? undefined
        : parseFrameRateOption('fps', values.fps),
    keyframeInterval: positiveIntegerOption(values, 'keyframe-interval'),
    videoBitrateKbps: match.bitrate
      ? undefined
      : positiveIntegerOption(values, 'video-bitrate'),
    audioBitrateKbps: positiveIntegerOption(values, 'audio-bitrate'),
    audioSampleRate: choice(
      'audio-rate',
      positiveIntegerOption(values, 'audio-rate'),
      [44100, 48000],
    ),
    audioChannels: choice(
      'audio-channels',
      positiveIntegerOption(values, 'audio-channels'),
      [1, 2],
    ),
    overwrite: values.overwrite,
    burnSubtitles: !values['no-subtitles'],
  };
}
