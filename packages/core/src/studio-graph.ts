import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { concurrentMap } from './concurrent-map.js';
import { availableParallelism } from 'node:os';
import {
  assetId,
  inside,
  libraryAsset,
  openProject,
  readJson,
  type LibraryAsset,
} from './studio.js';
import { hashJson } from './video-integrity.js';
import {
  isVideoDefinitionPath,
  parseVideoDefinition,
} from './video-definition.js';
import { compileDeclaredTimeline } from './video-compiler.js';
import { readVideoInput } from './video-files.js';
import { videoInputIdentity } from './video-input.js';
import { compileGraphic } from './video-graphics.js';
import { authoredFrameRate } from './time.js';

function targets(root: string, dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink())
        throw new Error('Unresolved symlink: ' + path);
      if (!entry.isDirectory())
        return isVideoDefinitionPath(entry.name) ? [relative(root, path)] : [];
      if (['.git', 'node_modules', '.opencut'].includes(entry.name)) return [];
      if (existsSync(join(path, 'opencut.json')))
        throw new Error('Nested project: ' + path);
      return targets(root, path);
    })
    .sort();
}
export async function projectGraph(directory: string) {
  const root = realpathSync(directory);
  const config = openProject(root);
  const profiles = existsSync(join(root, 'profiles'))
    ? readdirSync(inside(root, 'profiles'))
        .filter((file) => file.endsWith('.json'))
        .map((file) => file.slice(0, -5))
        .sort()
    : [];
  const catalog = new Map<string, LibraryAsset>();
  if (existsSync(join(root, 'assets')))
    for (const name of readdirSync(inside(root, 'assets')).sort()) {
      if (!name.endsWith('.json')) continue;
      const id = assetId.parse(name.slice(0, -5));
      const entry = libraryAsset.parse(
        readJson(inside(root, 'assets/' + name)),
      );
      catalog.set(id, entry);
    }
  const metadata = new Set(['opencut.json']);
  for (const [id, item] of catalog)
    if (item.managed) metadata.add('assets/' + id + '.json');
  const files = targets(root);
  const blockers: string[] = [];
  const nodes = await concurrentMap(
    files,
    Math.min(4, availableParallelism()),
    async (file) => {
      const path = join(root, file);
      const inputs = new Map<string, string | null>();
      const runtimeInputs = new Map<
        string,
        { identity: string | null; sha256: string | null }
      >();
      const recordInput = (name: string, identity: string | null) => {
        if (inputs.has(name) && inputs.get(name) !== identity)
          blockers.push(
            file + ' input changed during graph inspection ' + name,
          );
        inputs.set(name, identity);
      };
      const { value, params } = await readVideoInput(
        path,
        {},
        (input) => recordInput(input.path, input.identity),
        (edge) => {
          if (!edge.path && edge.specifier !== '@opencut/sdk')
            blockers.push(file + ' imports ' + edge.specifier);
        },
      );
      if (params !== undefined)
        blockers.push(file + ' has unenumerated parameters');
      const definition = parseVideoDefinition(value);
      await compileDeclaredTimeline({ path, definition }, {});
      const ids: string[] = [];
      for (const [id, item] of Object.entries(definition.assets ?? {})) {
        if (item.kind === 'graphic') {
          if (item.renderer === 'external' || item.renderer === 'provider') {
            blockers.push(file + ' has untraceable graphic renderer ' + id);
            continue;
          }
          try {
            const { frameRate, ...canvas } = definition.canvas;
            await compileGraphic(
              id,
              item,
              path,
              {
                ...canvas,
                frameRate: authoredFrameRate(frameRate),
              },
              (input) => {
                if (input.kind === 'graphic-runtime') {
                  const previous = runtimeInputs.get(input.path);
                  if (previous && previous.identity !== input.identity)
                    blockers.push(
                      file +
                        ' graphic runtime changed during graph inspection ' +
                        input.path,
                    );
                  const name = relative(root, input.path);
                  if (/^(sources|archives|\.opencut)\//.test(name))
                    blockers.push(file + ' reads protected storage directly');
                  runtimeInputs.set(input.path, {
                    identity: input.identity,
                    sha256:
                      input.fingerprint?.sha256 ?? previous?.sha256 ?? null,
                  });
                } else {
                  recordInput(input.path, input.identity);
                }
              },
            );
          } catch (error) {
            blockers.push(
              file +
                ' cannot trace graphic ' +
                id +
                ': ' +
                (error instanceof Error ? error.message : String(error)),
            );
          }
          continue;
        }
        const media = resolve(dirname(path), item.path);
        const entry = catalog.get(id);
        if (
          entry &&
          inputs.has(join(root, 'assets', id + '.json')) &&
          media === resolve(root, entry.path)
        ) {
          ids.push(id);
          if (entry.managed) continue;
        }
        recordInput(media, videoInputIdentity(media));
      }
      for (const font of Object.values(definition.fonts ?? {}))
        if ('path' in font) {
          const media = resolve(dirname(path), font.path);
          recordInput(media, videoInputIdentity(media));
        }
      for (const [input, observed] of runtimeInputs)
        if (
          !observed.identity ||
          !observed.sha256 ||
          videoInputIdentity(input) !== observed.identity
        )
          blockers.push(file + ' unresolved graphic runtime ' + input);
      let edited = 0;
      const dependencies = [];
      for (const [input, identity] of inputs) {
        const name = relative(root, input);
        if (/^(sources|archives|\.opencut)\//.test(name))
          blockers.push(file + ' reads protected storage directly');
        if (
          !identity ||
          videoInputIdentity(input) !== identity ||
          name.startsWith('..') ||
          realpathSync(input) !== input
        )
          blockers.push(file + ' unresolved input ' + name);
        const authored = !metadata.has(name);
        if (authored && identity)
          edited = Math.max(edited, lstatSync(input).mtimeMs);
        dependencies.push({ name, identity, authored });
      }
      return {
        file,
        retired: config.retired.includes(file),
        edited,
        dependencies: dependencies.sort((a, b) => a.name.localeCompare(b.name)),
        graphicRuntimes: [...runtimeInputs].sort(([a], [b]) =>
          a.localeCompare(b),
        ),
        ids,
        definition,
      };
    },
  );
  blockers.sort();
  const consumers = new Map<string, string[]>();
  for (const node of nodes)
    for (const id of node.ids) {
      const files = consumers.get(id) ?? [];
      files.push(node.file);
      consumers.set(id, files);
    }
  const assets = [...catalog].map(([id, item]) => ({
    id,
    ...item,
    consumers: consumers.get(id) ?? [],
  }));
  return {
    root,
    config,
    profiles,
    blockers,
    assets,
    nodes,
    revision: hashJson([config, assets, nodes]),
  };
}
export async function inspectProjectGraph(directory: string) {
  const { nodes, ...graph } = await projectGraph(directory);
  return {
    ...graph,
    nodes: nodes.map(({ file, retired, edited, dependencies, ids }) => ({
      file,
      retired,
      edited,
      inputs: dependencies.map((d) => d.name),
      assets: ids,
    })),
  };
}

export function projectStorage(
  graph: Awaited<ReturnType<typeof projectGraph>>,
) {
  const { root } = graph;
  const catalog = new Set(
    graph.assets.map((asset) => resolve(root, asset.path)),
  );
  const bytes = {
    sources: 0,
    archives: 0,
    deliveries: 0,
    cache: 0,
    temporary: 0,
    other: 0,
  };
  const skipped: string[] = [];
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const path = join(dir, entry.name);
      const name = relative(root, path);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) {
        skipped.push(name);
        continue;
      }
      const size = lstatSync(path).size;
      if (catalog.has(path) || name.startsWith('sources/'))
        bytes.sources += size;
      else if (name.startsWith('archives/')) bytes.archives += size;
      else if (name.startsWith('deliveries/')) bytes.deliveries += size;
      else if (name.startsWith('.opencut/cache/')) bytes.cache += size;
      else if (name.startsWith('.opencut/tmp/')) bytes.temporary += size;
      else bytes.other += size;
    }
  }
  walk(root);
  const budget = graph.config.cacheBudgetBytes;
  return {
    root,
    bytes,
    totalBytes: Object.values(bytes).reduce((a, b) => a + b, 0),
    cacheBudgetBytes: budget ?? null,
    overBudgetBytes:
      budget === undefined ? null : Math.max(0, bytes.cache - budget),
    sharedAssets: graph.assets
      .filter((a) => a.consumers.length > 1)
      .map(({ id, consumers }) => ({ id, consumers })),
    skipped: skipped.sort(),
  };
}
