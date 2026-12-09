import type { CommandOptions } from './commands.js';
import type { VideoProcessingOptions } from '@opencut/core/video';
import { positiveIntegerOption, UsageError } from './usage.js';

export const processingOptions = [
  'recipe-cache',
  'recipe-workers',
  'recipe-temp-bytes',
  'recipe-memory-bytes',
  'recipe-buffered-frames',
  'recipe-max-pixels',
  'recipe-timeout-ms',
] as const;

export const processingOptionHelp = `  --recipe-cache <directory> --recipe-workers <count> --recipe-temp-bytes <bytes>
  --recipe-memory-bytes <bytes> --recipe-buffered-frames <count> --recipe-max-pixels <count>
  --recipe-timeout-ms <milliseconds>`;

export function parseProcessingControls(
  values: Pick<CommandOptions, (typeof processingOptions)[number]>,
): VideoProcessingOptions {
  const integer = (key: (typeof processingOptions)[number]) =>
    positiveIntegerOption(values, key);
  const cacheDirectory = values['recipe-cache'];
  if (cacheDirectory !== undefined && !cacheDirectory.trim())
    throw new UsageError('--recipe-cache requires a directory.');
  return {
    cacheDirectory,
    concurrency: integer('recipe-workers'),
    maxTemporaryBytes: integer('recipe-temp-bytes'),
    maxNativeBytes: integer('recipe-memory-bytes'),
    maxBufferedFrames: integer('recipe-buffered-frames'),
    maxPixels: integer('recipe-max-pixels'),
    timeoutMs: integer('recipe-timeout-ms'),
  };
}
