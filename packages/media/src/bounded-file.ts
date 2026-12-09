import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';

export async function readBoundedFile(
  path: string,
  options: {
    maxBytes: number;
    signal?: AbortSignal | undefined;
    checkModificationTime?: boolean;
    invalidFile: () => Error;
    changedFile: () => Error;
  },
) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > options.maxBytes)
      throw options.invalidFile();
    // One extra byte distinguishes growth from an exact-size read.
    const bytes = await readFilePrefix(handle, stat.size + 1, options.signal);
    if (
      bytes.length !== stat.size ||
      (options.checkModificationTime &&
        (await handle.stat()).mtimeMs !== stat.mtimeMs)
    )
      throw options.changedFile();
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function readFilePrefix(
  handle: FileHandle,
  limit: number,
  signal?: AbortSignal,
) {
  const bytes = Buffer.alloc(limit);
  let count = 0;
  while (count < bytes.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(
      bytes,
      count,
      bytes.length - count,
      count,
    );
    if (!bytesRead) break;
    count += bytesRead;
  }
  return bytes.subarray(0, count);
}
