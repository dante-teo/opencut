import { publishNewText } from '@opencut/media';
import { realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  isVideoDefinitionPath,
  VideoDefinitionError,
} from './video-definition.js';
import type { ParsedVideoDefinition } from './video-definition.js';
import { packageEntryName } from './video-package-format.js';

import { checkGraphicAudio } from './graphic-audio.js';
import { compileVideoGraphics } from './video-graphics.js';
import { compileDefinition } from './video-compiler.js';

export async function compileRevisionDefinition(
  path: string,
  definition: ParsedVideoDefinition,
  options: Parameters<typeof compileDefinition>[1],
) {
  checkGraphicAudio(definition);
  const graphics = await compileVideoGraphics(
    path,
    definition,
    undefined,
    options?.signal,
  );
  return compileDefinition({ path, definition, graphics }, options);
}

export async function prepareRevisionOutput(input: string, output: string) {
  const path = resolve(output);
  const parent = await realpath(dirname(path));
  if (
    parent !== dirname(input) ||
    !isVideoDefinitionPath(path) ||
    basename(path) === packageEntryName
  )
    throw new VideoDefinitionError(
      'Choose a new .video.ts file beside the input definition.',
    );

  return async (revision: ParsedVideoDefinition, signal?: AbortSignal) => {
    await publishNewText(
      join(parent, basename(path)),
      'export default ' + JSON.stringify(revision, null, 2) + ';\n',
      { prefix: 'opencut-revision-', signal },
    );
    return path;
  };
}
