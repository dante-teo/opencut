import { publishNewText, readBoundedFile } from '@opencut/media';
import { realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  convertJsonVideoDefinition,
  packageEntryName,
  videoDefinitionFormats,
  VideoDefinitionError,
} from '@opencut/core/video';
import { withCommandCancellation } from './cancellation.js';
import { UsageError } from './usage.js';

const sourceSuffix = '.video.json';
const maxBytes = 8 * 1024 * 1024;

export async function runConvert(file: string, json: boolean | undefined) {
  if (!file.endsWith(sourceSuffix))
    throw new UsageError('Choose a .video.json file to convert.');
  await withCommandCancellation(async (signal) => {
    const input = await realpath(file);
    const sourceName = basename(input.endsWith(sourceSuffix) ? input : file);
    const stem = sourceName.slice(0, -sourceSuffix.length);
    const { suffix } = videoDefinitionFormats.typescript;
    const filename = stem + suffix;
    const path = join(
      dirname(input),
      filename === packageEntryName ? stem + '.converted' + suffix : filename,
    );
    const bytes = await readBoundedFile(input, {
      maxBytes,
      signal,
      checkModificationTime: true,
      invalidFile: () =>
        new VideoDefinitionError('Choose a regular JSON file up to 8 MiB.'),
      changedFile: () =>
        new VideoDefinitionError(
          'The JSON file changed while reading. Retry the conversion.',
        ),
    });
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const converted = convertJsonVideoDefinition(source);
    await publishNewText(path, converted, {
      prefix: 'opencut-convert-',
      signal,
      flush: true,
      linkError: (cause) =>
        cause.code === 'EEXIST'
          ? new VideoDefinitionError(
              `Conversion destination '${path}' already exists.`,
              { cause },
            )
          : cause,
    });

    console.log(json ? JSON.stringify({ path }) : `Saved ${path}`);
  });
}
