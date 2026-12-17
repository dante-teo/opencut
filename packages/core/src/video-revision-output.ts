import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  compareSemanticRevisions,
  type RevisionSnapshot,
} from './semantic-revision.js';

import { publishNewText } from '@opencut/media';
import { realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  parseVideoDefinition,
  isVideoDefinitionPath,
  VideoDefinitionError,
} from './video-definition.js';
import type { ParsedVideoDefinition } from './video-definition.js';
import { packageEntryName } from './video-package-format.js';

import { checkGraphicAudio } from './graphic-audio.js';
import { compileVideoGraphics } from './video-graphics.js';
import {
  compileDeclaredTimeline,
  compileDefinition,
} from './video-compiler.js';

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

/** Recompute operations against both inputs; never execute data supplied by a patch. */
export async function restoreRevision(
  before: RevisionSnapshot,
  after: RevisionSnapshot,
  input: unknown,
  output: string,
  signal?: AbortSignal,
) {
  if (dirname(before.path) !== dirname(after.path))
    throw new VideoDefinitionError(
      'Restore requires definitions beside one another for relative media paths.',
    );
  const selected = z
    .array(z.looseObject({ id: z.string() }))
    .min(1)
    .parse(input);
  const available = compareSemanticRevisions(before, after).patch;
  const revision = structuredClone(after.definition);
  const seen = new Set<string>();
  for (const operation of selected) {
    const { id } = operation;
    const expected = available.find((p) => p.id === id);
    const sources = before.definition.tracks.flatMap((t) =>
      t.clips.filter((c) => c.id === id),
    );
    const targets = revision.tracks.filter((t) =>
      t.clips.some((c) => c.id === id),
    );
    const target = targets[0];
    const source = sources[0];
    if (
      !expected ||
      seen.has(id) ||
      !isDeepStrictEqual(JSON.parse(JSON.stringify(expected)), operation) ||
      sources.length !== 1 ||
      targets.length !== 1 ||
      !target ||
      !source
    )
      throw new VideoDefinitionError(
        `Stale or ambiguous restore target '${id}'. Compare again.`,
      );
    seen.add(id);
    target.clips[target.clips.findIndex((c) => c.id === id)] =
      structuredClone(source);
    if ('asset' in source) {
      const asset = before.definition.assets![source.asset]!;
      revision.assets = { ...revision.assets, [source.asset]: asset };
    }
  }
  const parsed = parseVideoDefinition(revision);
  const publish = await prepareRevisionOutput(after.path, output);
  checkGraphicAudio(parsed);
  await compileDeclaredTimeline(
    { path: after.path, definition: parsed },
    { signal },
  );
  return publish(parsed, signal);
}
