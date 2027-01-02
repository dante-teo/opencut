import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, constants, mkdir, unlink } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assetId, inside, libraryAsset, openProject } from './studio.js';
import { fileLease, fingerprintFile } from './video-integrity.js';

export const recipeCleanupLeasePath = (cache: string) =>
  join(cache, '.cleanup-v1.sqlite');

export async function holdRecipeCache(cache: string, signal?: AbortSignal) {
  await mkdir(cache, { recursive: true, mode: 0o700 });
  return fileLease(recipeCleanupLeasePath(cache), signal, true, 'read');
}

export async function withRecipeCacheUse<T>(
  cache: string,
  signal: AbortSignal | undefined,
  use: () => Promise<T>,
) {
  const release = await holdRecipeCache(cache, signal);
  try {
    return await use();
  } finally {
    release?.();
  }
}

export function withProjectCacheUse<T>(
  workspace: string | undefined,
  cache: string,
  signal: AbortSignal | undefined,
  use: () => Promise<T>,
) {
  const run = () => withRecipeCacheUse(cache, signal, use);
  return workspace && workspace !== resolve(cache)
    ? withRecipeCacheUse(workspace, signal, run)
    : run();
}

export async function withProjectWrite<T>(
  directory: string,
  write: (root: string) => Promise<T>,
) {
  const root = realpathSync(directory);
  openProject(root);
  const cache = directoryIn(directoryIn(root, '.opencut'), 'cache');
  const release = await fileLease(
    recipeCleanupLeasePath(cache),
    undefined,
    false,
    'exclusive',
  );
  if (!release) throw new Error('Project is busy.');
  try {
    return await write(root);
  } finally {
    release();
  }
}

export function initializeProject(directory: string) {
  const root = resolve(directory);
  mkdirSync(root);
  for (const dir of ['assets', 'shots', 'sequences', 'profiles', 'deliveries'])
    mkdirSync(join(root, dir));
  const add = (path: string, text: string) =>
    writeFileSync(join(root, path), text + '\n', { flag: 'wx' });
  add(
    'opencut.json',
    JSON.stringify(
      { name: basename(root), retired: [], lifecycle: {} },
      null,
      2,
    ),
  );
  add(
    'profiles/youtube.json',
    JSON.stringify({ longEdge: 3840, frameRate: 60 }),
  );
  add(
    'shots/title.shot.ts',
    `import { defineVideo } from '@opencut/sdk'

export default defineVideo({
  canvas: { width: 1280, height: 720, frameRate: 30, durationFrames: 60, backgroundColor: '#182032' },
  tracks: [{ type: 'text', id: 'titles', clips: [
    { id: 'intro', at: 0, duration: 60, text: { content: 'Opening', fontSize: 64 } }
  ] }]
})`,
  );
  add(
    'sequences/episode.sequence.ts',
    `import { sequence } from '@opencut/sdk'
import title from '../shots/title.shot.ts'

export default sequence(title)`,
  );
  add('.gitignore', '.opencut/\ndeliveries/');
  add(
    'AGENTS.md',
    'Edit shots and sequences in TypeScript. Reference assets by ID. Run opencut project graph . before changing shared inputs. Keep published masters in deliveries/. Never edit managed sources or archives directly. Review opencut project clean . and request approval before applying a plan.',
  );
  return { root, target: 'sequences/episode.sequence.ts' };
}
export function directoryIn(root: string, name: string) {
  const path = join(root, name);
  if (!existsSync(path)) mkdirSync(path);
  return inside(root, name);
}
export async function importAsset(
  directory: string,
  id: string,
  kind: string,
  source: string,
) {
  return withProjectWrite(directory, async (root) => {
    assetId.parse(id);
    const ext = extname(source).toLowerCase();
    if (!/^\.[a-z0-9]{1,12}$/.test(ext) || !lstatSync(source).isFile())
      throw new Error('Choose a regular media file with an extension.');
    const { sha256 } = await fingerprintFile(source);
    const file = randomUUID() + ext;
    const item = libraryAsset.parse({
      kind,
      path: 'sources/' + file,
      managed: { sha256, original: sha256, edited: Date.now() },
    });
    const dest = join(directoryIn(root, 'sources'), file);
    const entry = join(directoryIn(root, 'assets'), id + '.json');
    await copyFile(source, dest, constants.COPYFILE_EXCL);
    try {
      if ((await fingerprintFile(dest)).sha256 !== sha256)
        throw new Error('Media changed during import.');
      writeFileSync(entry, JSON.stringify(item) + '\n', {
        flag: 'wx',
        flush: true,
      });
    } catch (error) {
      await unlink(dest);
      throw error;
    }
    return { id, ...item };
  });
}
