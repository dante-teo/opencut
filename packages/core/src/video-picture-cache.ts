import { mkdir, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  accountRenderFile,
  MediaError,
  recipeBackendVersion,
  SourceChangedError,
} from '@opencut/media';
import type { PictureCache } from '@opencut/media';
import type { CompiledVideo } from './video-compiler.js';
import { videoInputIdentity } from './video-input.js';
import { findMediaEntry, materializeMediaEntry } from './video-media-cache.js';

export async function openPictureCache(
  directory: string,
  video: CompiledVideo,
  signal: AbortSignal = new AbortController().signal,
  compiledIdentity = video.sourceIdentity,
): Promise<PictureCache> {
  if (!directory.trim())
    throw new MediaError('Choose a picture cache directory.');
  const root = resolve(directory, 'picture-v1');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const cache = await realpath(root);
  if (/[\r\n]/.test(cache))
    throw new MediaError('Picture cache paths cannot contain line breaks.');
  return {
    backend: await recipeBackendVersion(signal),
    encoded: {
      async find(key) {
        const found = await findMediaEntry(cache, key, 'mp4', signal);
        if (found?.directory === resolve(cache, key))
          return found.entry.metadata.path;
      },
      async store(key, encode) {
        const { entry } = await materializeMediaEntry(
          cache,
          key,
          'mp4',
          signal,
          encode,
        );
        return entry.metadata.path;
      },
    },
    sourceIdentity(path) {
      signal.throwIfAborted();
      const identity = compiledIdentity(path);
      const observed = videoInputIdentity(path);
      if (!identity || observed !== identity)
        throw new SourceChangedError(
          path,
          'picture cache planning',
          identity ?? null,
          observed,
        );
      return identity;
    },
    async materialize(key, encode, active = signal) {
      const { entry, reused } = await materializeMediaEntry(
        cache,
        key,
        'mkv',
        active,
        async (path) => {
          const metadata = await encode(path);
          await accountRenderFile(path);
          return metadata;
        },
      );
      return { path: entry.metadata.path, reused };
    },
  };
}
