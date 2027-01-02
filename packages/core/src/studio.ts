import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { z } from 'zod';
import { identifyVideoInput, type RecordVideoInput } from './video-input.js';
import { createDelivery } from './video-delivery.js';
import {
  addTimes,
  subtractTimes,
  frameTime,
  authoredFrameRate,
  type RationalTime,
} from './time.js';
import { sampledAssetIds, type VideoDefinition } from './video-definition.js';

const retention = z
  .strictObject({
    enabled: z.literal(true),
    days: z.number().finite().nonnegative(),
  })
  .or(
    z.strictObject({
      enabled: z.literal(false),
      days: z.number().nonnegative().optional(),
    }),
  );
export const projectSchema = z.strictObject({
  name: z.string().trim().min(1),
  cacheBudgetBytes: z.int().nonnegative().optional(),
  retired: z.array(z.string().min(1)).default([]),
  lifecycle: z
    .strictObject({
      deduplicate: retention.optional(),
      trim: retention.optional(),
      archive: retention.optional(),
      expire: retention.optional(),
      cache: retention.optional(),
      artifacts: retention.optional(),
    })
    .default({}),
});
export type StudioProject = z.input<typeof projectSchema>;
export const assetId = z
  .string()
  .regex(/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,119}$/u);
export const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const libraryAsset = z
  .strictObject({
    kind: z.enum(['video', 'image', 'audio']),
    path: z.string().min(1),
    managed: z
      .strictObject({
        sha256: digest,
        original: digest,
        edited: z.number().nonnegative(),
        offsetFrames: z.int().nonnegative().optional(),
        rate: z.int().positive().optional(),
      })
      .optional(),
  })
  .refine(
    (item) =>
      !item.managed || /^sources\/[a-f0-9-]{36}\.[a-z0-9]+$/.test(item.path),
    'Invalid managed source',
  );
export type LibraryAsset = z.infer<typeof libraryAsset>;
const delivery = z.strictObject({
  longEdge: z.int().positive(),
  frameRate: z.int().positive(),
  nativeSources: z.array(z.string()).optional(),
  interpolateShots: z.array(z.string()).optional(),
});
const profiles = new AsyncLocalStorage<string>();
export function withDeliveryProfile<T>(name: string, run: () => T) {
  return profiles.run(assetId.parse(name), run);
}
export function currentProfile() {
  return profiles.getStore();
}
export function projectRoot(file: string) {
  let root = dirname(resolve(file));
  while (!existsSync(join(root, 'opencut.json'))) {
    if (dirname(root) === root)
      throw new Error(
        'Missing opencut.json. Choose a shot or sequence inside an OpenCut project.',
      );
    root = dirname(root);
  }
  return root;
}
export function projectCache(file: string) {
  const root = projectRoot(realpathSync(file));
  const parent = join(root, '.opencut');
  const cache = join(parent, 'cache');
  for (const path of [parent, cache]) if (existsSync(path)) inside(root, path);
  return cache;
}
export function inside(root: string, path: string) {
  const full = resolve(root, path);
  if (!full.startsWith(root + sep) || realpathSync(full) !== full)
    throw new Error('Expected a project file without symlinks: ' + path);
  return full;
}
export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}
export function openProject(root: string) {
  return projectSchema.parse(readJson(inside(root, 'opencut.json')));
}
function shiftSource(
  value: number | RationalTime,
  frames: number,
  rate: number,
) {
  if (typeof value === 'number') {
    if (value + frames < 0)
      throw new Error('Shot exceeds compacted asset bounds.');
    return value + frames;
  }
  const offset = frameTime(Math.abs(frames), authoredFrameRate(rate));
  return frames < 0 ? subtractTimes(value, offset) : addTimes(value, offset);
}

export function bindTarget(
  file: string,
  value: unknown,
  record?: RecordVideoInput,
  profile?: string,
) {
  const root = projectRoot(file);
  const read = (path: string) => {
    const input = identifyVideoInput(join(root, path), 'source');
    record?.(input);
    const data = readJson(inside(root, path));
    if (identifyVideoInput(input.path, 'source').identity !== input.identity)
      throw new Error('Project input changed: ' + path);
    return data;
  };
  projectSchema.parse(read('opencut.json'));
  if (
    !value ||
    typeof value !== 'object' ||
    !('tracks' in value) ||
    !Array.isArray(value.tracks)
  )
    return value;
  const target = value as VideoDefinition;
  const assets = { ...target.assets };
  const used = new Map<string, LibraryAsset>();
  function bindAsset(id: string, kind: string) {
    if (!Object.hasOwn(assets, id)) {
      const pathKey = 'assets/' + assetId.parse(id) + '.json';
      if (!existsSync(join(root, pathKey))) {
        record?.(identifyVideoInput(join(root, pathKey), 'source'));
        throw new Error(
          'Choose a named ' + kind + ' asset. Missing ' + pathKey,
        );
      }
      const item = libraryAsset.parse(read(pathKey));
      const path = resolve(root, item.path);
      if (!path.startsWith(root + sep) || isAbsolute(item.path))
        throw new Error('Invalid project asset path: ' + item.path);
      assets[id] = { kind: item.kind, path: relative(dirname(file), path) };
      used.set(id, item);
    }
    return used.get(id)?.managed;
  }
  for (const track of target.tracks)
    for (const clip of track.clips) {
      if (!('asset' in clip)) continue;
      const info = bindAsset(clip.asset, track.type);
      if (info?.offsetFrames === undefined) continue;
      if (info.rate !== target.canvas.frameRate || clip.sourceOut === undefined)
        throw new Error('Shot exceeds compacted asset bounds: ' + clip.asset);
      clip.sourceIn = shiftSource(
        clip.sourceIn ?? 0,
        -info.offsetFrames,
        info.rate,
      );
      clip.sourceOut = shiftSource(
        clip.sourceOut,
        -info.offsetFrames,
        info.rate,
      );
    }
  for (const id of sampledAssetIds(target.assets)) {
    if (bindAsset(id, 'video')?.offsetFrames !== undefined)
      throw new Error(
        'Cannot sample original frames from compacted asset: ' + id,
      );
  }
  const bound = used.size ? { ...target, assets } : target;
  if (!profile) return bound;
  const {
    longEdge,
    frameRate,
    nativeSources = [],
    interpolateShots = [],
  } = delivery.parse(read('profiles/' + assetId.parse(profile) + '.json'));
  return createDelivery(bound, {
    longEdge,
    frameRate,
    nativeSources,
    interpolateShots,
  });
}

export function authoredTarget(file: string, value: VideoDefinition) {
  const target = structuredClone(value);
  const root = projectRoot(file);
  for (const [id, asset] of Object.entries(target.assets ?? {})) {
    if (
      asset.kind === 'graphic' ||
      Object.keys(asset).some((k) => k !== 'kind' && k !== 'path') ||
      !assetId.safeParse(id).success
    )
      continue;
    const path = join(root, 'assets', id + '.json');
    if (!existsSync(path)) continue;
    const record = libraryAsset.parse(readJson(inside(root, path)));
    if (
      record.kind !== asset.kind ||
      resolve(root, record.path) !== resolve(dirname(file), asset.path)
    )
      continue;
    for (const track of target.tracks)
      for (const clip of track.clips) {
        if (
          !('asset' in clip) ||
          clip.asset !== id ||
          record.managed?.offsetFrames === undefined
        )
          continue;
        const { rate, offsetFrames } = record.managed;
        if (rate !== target.canvas.frameRate || clip.sourceOut === undefined)
          throw new Error('Cannot recover source coordinates for ' + id);
        clip.sourceIn = shiftSource(clip.sourceIn ?? 0, offsetFrames, rate);
        clip.sourceOut = shiftSource(clip.sourceOut, offsetFrames, rate);
      }
    delete target.assets![id];
  }
  return target;
}
