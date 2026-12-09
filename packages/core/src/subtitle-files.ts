import { publishNewText, readBoundedFile } from '@opencut/media';
import { resolve } from 'node:path';
import {
  parseSubtitles,
  serializeSubtitles,
  SubtitleError,
  subtitleFormat,
} from './subtitle-formats.js';
import type { SubtitleCueInput } from './subtitles.js';

const maxBytes = 16 * 1024 * 1024;

export async function readSubtitleFile(file: string, signal?: AbortSignal) {
  const format = subtitleFormat(file);
  signal?.throwIfAborted();
  const bytes = await readBoundedFile(resolve(file), {
    maxBytes,
    signal,
    invalidFile: () =>
      new SubtitleError('Choose a regular subtitle file up to 16 MiB.'),
    changedFile: () =>
      new SubtitleError(
        'Subtitle file size changed while reading. Retry the import.',
      ),
  });
  let data: string;
  try {
    const encoding =
      bytes[0] === 0xff && bytes[1] === 0xfe
        ? 'utf-16le'
        : bytes[0] === 0xfe && bytes[1] === 0xff
          ? 'utf-16be'
          : 'utf-8';
    data = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new SubtitleError(
      'Subtitle file must be UTF-8 or BOM-marked UTF-16.',
      { cause },
    );
  }
  return { format, cues: parseSubtitles(data, format) };
}

export async function writeSubtitleFile(
  file: string,
  cues: readonly SubtitleCueInput[],
  signal?: AbortSignal,
) {
  const path = resolve(file);
  const format = subtitleFormat(path);
  const data = serializeSubtitles(cues, format);
  signal?.throwIfAborted();
  await publishNewText(path, data, {
    prefix: 'opencut-subtitles-',
    signal,
    linkError: (cause) =>
      new SubtitleError(
        `Cannot publish subtitle sidecar '${path}'. Choose a new path on a filesystem that supports hard links.`,
        { cause },
      ),
  });
  return { path, format, cueCount: cues.length };
}
