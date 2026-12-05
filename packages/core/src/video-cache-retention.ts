import { nativeKernels } from '@opencut/media/native-kernels';
import { recipeCleanupLeasePath, withRecipeCacheUse } from './video-build.js';
import { fileLease } from './video-integrity.js';
import { videoRecipeCacheDirectory } from './video-processing.js';

const defaultCacheLimit = 20 * 1024 ** 3;

function loadSqlite() {
  // Node 24.12 emits this warning while loading SQLite. The cache lease can
  // load it before a command has written its JSON diagnostic to stderr.
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning: string | Error, ...args: unknown[]) => {
    if (
      args[0] === 'ExperimentalWarning' &&
      warning ===
        'SQLite is an experimental feature and might change at any time'
    )
      return;
    Reflect.apply(emitWarning, process, [warning, ...args]);
  };
  try {
    process.getBuiltinModule('node:sqlite');
  } finally {
    process.emitWarning = emitWarning;
  }
}

export async function withDefaultVideoCacheRetention<T>(
  cacheDirectory: string | undefined,
  use: () => Promise<T>,
  warn: (message: string) => void,
  signal?: AbortSignal,
) {
  const cache = videoRecipeCacheDirectory();
  if (videoRecipeCacheDirectory(cacheDirectory) !== cache) return use();

  const configured = process.env.OPENCUT_CACHE_MAX_BYTES;
  const limit =
    configured === undefined ? defaultCacheLimit : Number(configured);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(
      'OPENCUT_CACHE_MAX_BYTES must be a positive whole number of bytes.',
    );
  }

  loadSqlite();
  try {
    return await withRecipeCacheUse(cache, signal, use);
  } finally {
    try {
      const release = await fileLease(
        recipeCleanupLeasePath(cache),
        undefined,
        false,
        'exclusive',
      );
      if (release) {
        try {
          const remainingBytes = nativeKernels().trimRecipeCache(cache, limit);
          if (remainingBytes > limit) {
            warn(
              `OpenCut's cache still uses ${remainingBytes} bytes after eviction. Its limit is ${limit} bytes. Other cache files were preserved.`,
            );
          }
        } finally {
          release();
        }
      }
    } catch (error) {
      warn(
        `Could not trim OpenCut's cache: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
