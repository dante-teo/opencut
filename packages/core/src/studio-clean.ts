import { sampledAssetIds } from './video-definition.js';
import { probeMedia } from '@opencut/media';
import { compileVideoInput } from './video-files.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { rmdir, unlink, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  archiveSource,
  verifyArchive,
  verifyFile,
  verifyRebuildInput,
} from './studio-archive.js';
import { trimLosslessly, type TrimRange } from './studio-trim.js';
import { projectGraph, projectStorage } from './studio-graph.js';
import { inside, libraryAsset, readJson, type LibraryAsset } from './studio.js';
import {
  fingerprintFile,
  hashJson,
  writeCheckpoint,
} from './video-integrity.js';
import { withProjectWrite } from './studio-storage.js';
import { hasOnlyMediaArtifacts, readMediaEntry } from './video-media-cache.js';

type Graph = Awaited<ReturnType<typeof projectGraph>>;
type Stage = keyof Graph['config']['lifecycle'];
type Asset = Graph['assets'][number];
type Target = Graph['nodes'][number];
function placementRange(
  { definition }: Target,
  id: string,
): TrimRange | undefined {
  const rate = definition.canvas.frameRate;
  if (
    typeof rate !== 'number' ||
    definition.transitions?.length ||
    definition.timing ||
    definition.professionalMix ||
    definition.audioProcessing ||
    sampledAssetIds(definition.assets).has(id)
  )
    return;
  const clips = definition.tracks.flatMap((track) =>
    track.clips
      .filter((clip) => 'asset' in clip && clip.asset === id)
      .map((clip) => ({ ...clip })),
  );
  const [clip] = clips;
  if (
    clips.length !== 1 ||
    !clip ||
    Object.keys(clip).some(
      (key) => !['id', 'asset', 'at', 'sourceIn', 'sourceOut'].includes(key),
    )
  )
    return;
  const { sourceIn: start = 0, sourceOut: end } = clip;
  if (typeof start !== 'number' || typeof end !== 'number' || start >= end)
    return;
  return { start, end, rate };
}
function sharedRange(asset: Asset, users: Target[]) {
  if (
    asset.kind === 'image' ||
    asset.managed?.original !== asset.managed?.sha256
  )
    return;
  const ranges = users.map((node) => placementRange(node, asset.id));
  const [first] = ranges;
  return first && ranges.every((range) => isDeepStrictEqual(range, first))
    ? first
    : undefined;
}

async function rebuildInputs(
  root: string,
  id: string,
  users: Target[],
  catalog: Map<string, Asset>,
) {
  const inputs: Record<string, string> = Object.create(null);
  const files = new Set<string>();
  const dependencies = new Set<string>();
  for (const user of users) {
    for (const input of user.dependencies)
      if (input.authored) files.add(input.name);
    for (const other of user.ids) if (other !== id) dependencies.add(other);
  }
  for (const name of files)
    inputs[name] = (await fingerprintFile(inside(root, name))).sha256;
  for (const other of dependencies) {
    const asset = catalog.get(other)!;
    if (!asset.managed) continue;
    await verifyRebuildInput(root, asset.path, asset.managed.sha256);
    inputs[asset.path] = asset.managed.sha256;
  }
  return inputs;
}

async function replaceSource(
  graph: Graph,
  id: string,
  before: LibraryAsset,
  after: LibraryAsset,
  affected: Target[],
) {
  const { root } = graph;
  const catalogPath = 'assets/' + id + '.json';
  const record = inside(root, catalogPath);
  const check = async () => {
    for (const node of affected)
      await compileVideoInput(join(root, node.file), {
        recipePlan: { pendingSources: new Map(), steps: [] },
      });
  };
  await check();
  if ((await projectGraph(root)).revision !== graph.revision)
    throw new Error('Inputs changed before replacement.');
  if (!isDeepStrictEqual(libraryAsset.parse(readJson(record)), before))
    throw new Error('Asset changed.');
  await verifyFile(root, after.path, after.managed!.sha256);
  await writeCheckpoint(record, after);
  try {
    await check();
    const next = await projectGraph(root);
    const updated = next.assets.find((asset) => asset.id === id);
    const unchangedInputs = (node: Target) =>
      node.dependencies.filter((input) => input.name !== catalogPath);
    const consumers = (node: Target) => [node.file, node.ids];
    if (
      next.blockers.length ||
      !isDeepStrictEqual(next.config, graph.config) ||
      !isDeepStrictEqual(
        next.nodes.map(unchangedInputs),
        graph.nodes.map(unchangedInputs),
      ) ||
      !isDeepStrictEqual(updated?.managed, after.managed) ||
      updated?.path !== after.path ||
      !isDeepStrictEqual(
        graph.nodes.map(consumers),
        next.nodes.map(consumers),
      ) ||
      next.assets.some((a) => a.path === before.path)
    )
      throw new Error('Replacement left unresolved consumers.');
    await verifyFile(root, after.path, after.managed!.sha256);
    await unlink(await verifyFile(root, before.path, before.managed!.sha256));
  } catch (error) {
    if (isDeepStrictEqual(libraryAsset.parse(readJson(record)), after))
      await writeCheckpoint(record, before);
    throw error;
  }
}
async function plan(graph: Graph, scope: 'all' | 'cache') {
  const {
    root,
    assets,
    nodes,
    revision,
    config: { lifecycle },
    blockers,
  } = graph;
  const catalog = new Map(assets.map((asset) => [asset.id, asset]));
  const targets = new Map(nodes.map((node) => [node.file, node]));
  const active = (asset: Asset) =>
    asset.consumers.some((file) => !targets.get(file)!.retired);
  const actions: { action: Action; run: RunAction }[] = [];
  const now = Date.now();
  const skipped: string[] = [];
  const due = (stage: Stage, edited: number) => {
    const policy = lifecycle[stage];
    return policy?.enabled && now - edited > policy.days * 86400000;
  };
  function add(
    stage: Stage,
    subject: string,
    estimatedBytes: number,
    proof: unknown,
    run: RunAction,
  ) {
    actions.push({
      action: {
        stage,
        subject,
        estimatedBytes,
        consumers: catalog.get(subject)?.consumers ?? [],
        ...(stage === 'trim' && { range: proof as TrimRange }),
        actionId: hashJson([root, revision, stage, subject, proof]),
      },
      run,
    });
  }
  const archived = new Set<string>();
  const protectedSources = new Set<string>();
  const mediaStages =
    lifecycle.trim?.enabled ||
    lifecycle.archive?.enabled ||
    lifecycle.deduplicate?.enabled;
  if (scope === 'all') {
    if (mediaStages || lifecycle.expire?.enabled) await planArchives();
    if (mediaStages) await planSources();
  }
  await planCaches();
  if (blockers.length) actions.length = 0;
  const estimatedBytes = actions.reduce(
    (total, { action }) => total + action.estimatedBytes,
    0,
  );
  return { actions, skipped, blockers, revision, estimatedBytes };

  async function planArchives() {
    if (!existsSync(join(root, 'archives'))) return;
    for (const name of readdirSync(inside(root, 'archives')).sort()) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const key = name.slice(0, -5);
      const { record, archive, file } = await verifyArchive(root, key);
      const { asset, id } = record;
      archived.add(asset.path);
      for (const [path, digest] of Object.entries(record.inputs)) {
        if (!path.startsWith('sources/')) continue;
        protectedSources.add(path);
        await verifyRebuildInput(root, path, digest);
      }
      if (!due('expire', record.created)) continue;
      const current = catalog.get(id);
      if (
        !current ||
        current.path !== asset.path ||
        !existsSync(join(root, asset.path)) ||
        active(current)
      ) {
        skipped.push(id + ': archive is still required or held');
        continue;
      }
      await verifyFile(root, asset.path, asset.managed!.sha256);
      const bytes = lstatSync(archive).size + lstatSync(file).size;
      add('expire', key, bytes, record, async () => {
        await verifyArchive(root, key);
        await recheck();
        await verifyFile(root, asset.path, asset.managed!.sha256);
        await unlink(archive);
        await unlink(file);
        return bytes;
      });
    }
  }

  async function planSources() {
    const paths = Map.groupBy(assets, (a) => a.path);
    const copies = Map.groupBy(assets, (a) => a.managed?.sha256);
    const seen = new Map<string, Asset>();
    for (const asset of [...assets].sort(
      (a, b) => Number(active(b)) - Number(active(a)),
    )) {
      const { id, consumers, ...item } = asset;
      const { managed, path } = item;
      if (!managed) continue;
      const protectedInput = protectedSources.has(path);
      if (archived.has(path) && !existsSync(join(root, path))) {
        skipped.push(id + ': archived');
        continue;
      }
      const source = await verifyFile(root, path, managed.sha256);
      const bytes = lstatSync(source).size;
      const users = consumers.map((file) => targets.get(file)!);
      if (users.some((node) => node.graphicRuntimes.length)) {
        skipped.push(
          id + ': graphic runtime is not preserved by source cleanup',
        );
        continue;
      }
      const edited = Math.max(managed.edited, ...users.map((n) => n.edited));
      const duplicate = seen.get(managed.sha256);
      if (!duplicate) seen.set(managed.sha256, asset);
      if (
        !users.length ||
        active(asset) ||
        archived.has(path) ||
        paths.get(path)!.length > 1
      ) {
        skipped.push(id + ': unused, active, shared or archive-protected');
        continue;
      }
      if (
        !protectedInput &&
        duplicate &&
        duplicate.kind === item.kind &&
        duplicate.path !== path &&
        due('deduplicate', edited)
      ) {
        add('deduplicate', id, bytes, duplicate.path, async () => {
          await replaceSource(
            graph,
            id,
            item,
            { ...item, path: duplicate.path },
            users,
          );
          return bytes;
        });
        continue;
      }
      if (copies.get(managed.sha256)!.length > 1) {
        skipped.push(id + ': identical shared media');
        continue;
      }
      const range = sharedRange(asset, users);
      const trimDue = due('trim', edited);
      if (!protectedInput && trimDue && range) {
        const metadata = await probeMedia(source);
        const duration = metadata.durationSeconds ?? 0;
        const estimated = duration
          ? Math.max(
              0,
              Math.floor(
                bytes *
                  (1 - (range.end - range.start) / (range.rate * duration)),
              ),
            )
          : 0;
        add('trim', id, estimated, range, async () => {
          const path =
            'sources/' +
            randomUUID() +
            (item.kind === 'audio' ? '.wav' : '.mov');
          const output = join(root, path);
          try {
            trimLosslessly(source, output, range);
            const result = await fingerprintFile(output);
            if (result.bytes >= bytes) throw new Error('No lossless savings.');
            await recheck();
            await replaceSource(
              graph,
              id,
              item,
              {
                ...item,
                path,
                managed: {
                  ...managed,
                  sha256: result.sha256,
                  offsetFrames: range.start,
                  rate: range.rate,
                },
              },
              users,
            );
            return bytes - result.bytes;
          } catch (error) {
            if (
              existsSync(output) &&
              libraryAsset.parse(
                readJson(inside(root, 'assets/' + id + '.json')),
              ).path !== path
            )
              await unlink(output);
            throw error;
          }
        });
      } else if (trimDue)
        skipped.push(
          id + ': trim requires the same simple range in every target',
        );
      if (due('archive', edited)) {
        add('archive', id, 0, managed.sha256, async () => {
          const inputs = await rebuildInputs(root, id, users, catalog);
          const key = await archiveSource(root, id, item, inputs);
          const { archive, file } = await verifyArchive(root, key);
          for (const [dep, hash] of Object.entries(inputs))
            await verifyRebuildInput(root, dep, hash);
          await recheck();
          await unlink(await verifyFile(root, path, managed.sha256));
          return {
            archiveId: key,
            savedBytes: bytes - lstatSync(archive).size - lstatSync(file).size,
          };
        });
      }
    }
  }

  async function recheck() {
    if ((await projectGraph(root)).revision !== revision)
      throw new Error('Project changed during housekeeping.');
  }

  async function planCaches() {
    const cache = join(root, '.opencut', 'cache');
    const live = join(cache, 'live-v1');
    if (lifecycle.cache?.enabled && existsSync(live)) {
      for (const name of readdirSync(inside(root, live)).sort()) {
        if (!/^[a-f0-9]{64}\.section$/.test(name)) continue;
        const file = inside(root, join(live, name));
        const info = lstatSync(file);
        if (
          !info.isFile() ||
          info.nlink !== 1 ||
          info.size <= 40 ||
          info.size > 32 * 1024 ** 2 ||
          !due('cache', info.mtimeMs)
        )
          continue;
        const data = await readFile(file);
        if (
          !createHash('sha256')
            .update(name.slice(0, 64))
            .update(data.subarray(32))
            .digest()
            .equals(data.subarray(0, 32))
        )
          continue;
        const hash = createHash('sha256').update(data).digest('hex');
        add(
          'cache',
          relative(root, file),
          info.size,
          [hash, info.mtimeMs],
          async () => {
            await unlink(await verifyFile(root, file, hash));
            return info.size;
          },
        );
      }
    }
    for (const sub of ['', 'graphics-v1', 'picture-v1']) {
      const stage = sub ? 'cache' : 'artifacts';
      const dir = join(cache, sub);
      if (!lifecycle[stage]?.enabled || !existsSync(dir)) continue;
      for (const key of readdirSync(inside(root, dir)).sort()) {
        if (!/^[a-f0-9]{64}$/.test(key)) continue;
        const location = inside(root, join(dir, key));
        if (!lstatSync(location).isDirectory()) continue;
        const format = readdirSync(location)
          .find((f) => /^media\.[a-z0-9]+$/.test(f))
          ?.slice(6);
        if (!format) continue;
        const entry = await readMediaEntry(location, key, format);
        if (
          !entry ||
          !(await hasOnlyMediaArtifacts(location, entry)) ||
          entry.artifacts.some((a) => a.links !== 1)
        )
          continue;
        const files = entry.artifacts.map((a) => join(location, a.name));
        if (!due(stage, Math.max(...files.map((f) => lstatSync(f).mtimeMs))))
          continue;
        const bytes = entry.artifacts.reduce((sum, a) => sum + a.bytes, 0);
        add(
          stage,
          relative(root, location),
          bytes,
          entry.artifacts,
          async () => {
            const next = await readMediaEntry(location, key, format);
            if (
              !next ||
              !isDeepStrictEqual(next.artifacts, entry.artifacts) ||
              !(await hasOnlyMediaArtifacts(location, next))
            )
              throw new Error('Cache changed.');
            for (const a of entry.artifacts)
              await unlink(
                await verifyFile(root, join(location, a.name), a.sha256),
              );
            await rmdir(location);
            return bytes;
          },
        );
      }
    }
  }
}

type RunAction = () => Promise<
  number | { savedBytes: number; archiveId: string }
>;
interface Action {
  stage: Stage;
  subject: string;
  consumers: string[];
  range?: TrimRange;
  estimatedBytes: number;
  actionId: string;
}
export interface HousekeepingPlan {
  dryRun: true;
  actions: Action[];
  estimatedBytes: number;
  revision: string;
  skipped: string[];
  blockers: string[];
}
export type AppliedAction = Action & {
  dryRun: false;
  savedBytes: number;
  archiveId?: string;
};
export function housekeeping(directory: string): Promise<HousekeepingPlan>;
export function housekeeping(
  directory: string,
  apply: string,
): Promise<AppliedAction>;
export function housekeeping(
  directory: string,
  apply?: string,
): Promise<HousekeepingPlan | AppliedAction>;
export async function housekeeping(
  directory: string,
  apply?: string,
): Promise<HousekeepingPlan | AppliedAction> {
  if (apply === undefined) {
    const { actions, ...info } = await plan(
      await projectGraph(directory),
      'all',
    );
    return {
      ...info,
      dryRun: true,
      actions: actions.map(({ action }) => action),
    };
  }
  return withProjectWrite(directory, async (root): Promise<AppliedAction> => {
    const { actions } = await plan(await projectGraph(root), 'all');
    const selected = actions.find(({ action }) => action.actionId === apply);
    if (!selected)
      throw new Error('Stale, blocked or unauthorized housekeeping action.');
    const { run, action } = selected;
    const result = await run();
    return {
      dryRun: false,
      ...action,
      ...(typeof result === 'number' ? { savedBytes: result } : result),
    };
  });
}

export async function housekeepingCacheBatch(directory: string, ids: string[]) {
  if (!ids.length || new Set(ids).size !== ids.length)
    throw new Error('Provide distinct authorized cache action IDs.');
  return withProjectWrite(directory, async (root) => {
    const { actions } = await plan(await projectGraph(root), 'cache');
    const byId = new Map(
      actions.map((entry) => [entry.action.actionId, entry]),
    );
    const selected = ids.map((id) => byId.get(id));
    if (
      selected.some(
        (entry) =>
          !entry || !['cache', 'artifacts'].includes(entry.action.stage),
      )
    )
      throw new Error('Stale, blocked or unauthorized cache action.');
    const applied: AppliedAction[] = [];
    for (const entry of selected) {
      const { action, run } = entry!;
      try {
        const result = await run();
        applied.push({
          dryRun: false,
          ...action,
          ...(typeof result === 'number' ? { savedBytes: result } : result),
        });
      } catch (error) {
        return {
          dryRun: false as const,
          applied,
          failed: {
            actionId: action.actionId,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }
    return { dryRun: false as const, applied, failed: null };
  });
}

export async function inspectProjectStorage(directory: string) {
  const graph = await projectGraph(directory);
  const { estimatedBytes, blockers } = await plan(graph, 'cache');
  return {
    ...projectStorage(graph),
    estimatedCacheSavingsBytes: estimatedBytes,
    blockers,
  };
}
