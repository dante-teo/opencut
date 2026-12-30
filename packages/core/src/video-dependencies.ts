import { errorMessage } from '@opencut/shared';
import { authoredFrameRate } from './time.js';
import {
  access,
  constants,
  lstat,
  mkdtemp,
  readdir,
  realpath,
  rmdir,
  stat,
} from 'node:fs/promises';
import { nativeKernels } from '@opencut/media/native-kernels';
import { compareAudioPackets } from '@opencut/media';
import { preflightVideoAudioReuse } from './video-audio-reuse.js';
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  join,
  sep,
} from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileGraphic } from './video-graphics.js';
import { compileVideoInput, readVideoInput } from './video-files.js';
import { parseVideoDefinition } from './video-definition.js';
import type { ScriptImport } from './video-script.js';
import { scanPackageImports } from './video-package-imports.js';
import { fileLease, hashJson, ifPresent } from './video-integrity.js';
import { videoRecipeCacheDirectory } from './video-processing.js';
import type { RecipePlanStep } from './video-processing.js';
import {
  closeoutProof,
  verifyCloseoutInputs,
  verifyRebuildStages,
  type RebuildStage,
} from './video-closeout.js';
import type { CloseoutRequiredFile } from './video-closeout.js';
import {
  buildReceiptsDirectory,
  buildRetainsRecipeMedia,
  listDefinitionBuildArtifacts,
  readCompileReceipts,
  recipeCleanupLeasePath,
} from './video-build.js';
import {
  hasOnlyMediaArtifacts,
  mediaStageDirectory,
  readMediaEntry,
} from './video-media-cache.js';
import type { MediaFingerprint } from './video-media-cache.js';
import { assertSourceIdentity, videoInputIdentity } from './video-input.js';
import { readDeliveryReport } from './video-render-report.js';

interface Reference {
  role: string;
  owner: string;
  direct: boolean;
}
const isDeliveryRole = (role: string) =>
  role === 'export' || role === 'unverified-export';
const renderRoles = new Set([
  'approved-audio',
  'original-approved-audio',
  'replacement-audio',
  'picture-baseline',
  'picture-baseline-report',
]);

async function inspectDependencyPath(
  path: string,
  renderInput: boolean,
  delivery: boolean,
) {
  try {
    const [resolved, info] = await Promise.all([
      ifPresent(realpath(path)),
      ifPresent(stat(path)),
    ]);
    const resolvedPath = resolved ?? path;
    if (!info) return { resolvedPath, status: 'missing' } as const;
    if (!info.isFile()) return { resolvedPath, status: 'not-file' } as const;
    if (renderInput) await access(path, constants.R_OK);
    return { resolvedPath, status: 'present', bytes: info.size } as const;
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === 'ENOTDIR' || error.code === 'ENOENT')
        return { resolvedPath: path, status: 'missing' } as const;
      if (
        (renderInput || delivery) &&
        (error.code === 'EACCES' ||
          error.code === 'EPERM' ||
          error.code === 'ELOOP')
      )
        return { resolvedPath: path, status: 'unreadable' } as const;
    }
    throw error;
  }
}

type Options = {
  params?: unknown;
  signal?: AbortSignal;
  artifactRoots?: string[] | undefined;
  recipeCache?: string | undefined;
  renderReport?: string | undefined;
  audioFrom?: string | undefined;
  cleanupPlan?: boolean | undefined;
  closeout?: boolean | undefined;
};

async function checkReplacementAudio(
  definition: string,
  cache: string,
  delivery: Awaited<ReturnType<typeof readDeliveryReport>>,
  path: string,
  { params, signal }: Options,
) {
  try {
    if (!delivery.definitionVerified || delivery.reason)
      throw new Error(
        'Replacement audio requires a verified delivery for this definition.',
      );
    const { audioFrom } = await preflightVideoAudioReuse(
      definition,
      delivery.output,
      path,
      {
        params,
        signal,
        processing: { cacheDirectory: cache },
        audioMixEdit: delivery.audioMixEdit,
        musicSelection: delivery.musicSelection,
        ...(delivery.quality && { quality: delivery.quality }),
      },
      { ...delivery.audioControls, signal },
      delivery.audioCopy,
    );
    if (audioFrom.identity === delivery.observedIdentity)
      throw new Error(
        'Use a separate audio source from the delivery being checked.',
      );
    const comparison = await compareAudioPackets(
      delivery.output,
      path,
      signal,
      { includeTiming: true },
    );
    if (!comparison.content.passed || !comparison.tracks[0]?.expectedPackets)
      throw new Error('Replacement AAC packets differ from the delivery.');
    if (!comparison.timing?.passed)
      throw new Error('Replacement AAC timing differs from the delivery.');
    if (
      videoInputIdentity(path) !== audioFrom.identity ||
      videoInputIdentity(delivery.output) !== delivery.observedIdentity
    )
      throw new Error('Audio source or delivery changed during verification.');
    return {
      path,
      status: 'verified' as const,
      identity: audioFrom.identity,
      comparison,
    };
  } catch (error) {
    signal?.throwIfAborted();
    return { path, status: 'blocked' as const, reason: errorMessage(error) };
  }
}

async function* artifacts(root: string, signal?: AbortSignal) {
  const todo = [root];
  let visited = 0;
  while (todo.length) {
    signal?.throwIfAborted();
    if (++visited > 20000)
      throw new Error(
        `Artifact root '${root}' exceeds 20000 entries. Choose a narrower root.`,
      );
    const path = todo.pop()!;
    const info = await ifPresent(lstat(path));
    if (!info) continue;
    if (info.isDirectory())
      for (const name of (await readdir(path)).sort().reverse())
        todo.push(join(path, name));
    else yield { path, info };
  }
}

export async function inspectVideoDependencies(
  file: string,
  options: Options = {},
) {
  const { signal } = options;
  const entries = new Map<string, Reference[]>();
  const cacheFingerprints = new Map<string, MediaFingerprint>();
  const diagnostics: {
    owner: string;
    message: string;
    code?: string;
    reason?: string;
  }[] = [];
  function add(path: string, role: string, owner: string, direct: boolean) {
    const refs = entries.get(path) ?? [];
    refs.push({ role, owner, direct });
    entries.set(path, refs);
  }
  const edges: ScriptImport[] = [];
  const imports = new Set<string>();
  const localImport = (specifier: string) =>
    /^(?:\.{1,2}\/|\/|file:)/.test(specifier);
  const { path, value, verified } = await readVideoInput(
    file,
    options,
    (input) => {
      imports.add(input.path);
    },
    (edge) => edges.push(edge),
  ).catch(async (error: unknown) => {
    signal?.throwIfAborted();
    if (
      !edges.some(
        ({ specifier, unresolved }) => unresolved && localImport(specifier),
      )
    )
      throw error;
    const path = await realpath(file);
    diagnostics.push({
      owner: basename(path),
      message: errorMessage(error),
    });
    return { path, value: undefined, verified: undefined };
  });
  const root = dirname(path);
  const ownerPath = (file: string) => relative(root, file) || '.';
  add(path, 'definition', ownerPath(path), true);
  for (const edge of edges) {
    const { parent, specifier } = edge;
    if (!edge.path && !localImport(specifier)) continue;
    const target =
      edge.path ?? fileURLToPath(new URL(specifier, pathToFileURL(parent)));
    add(target, 'definition-module', ownerPath(parent), parent === path);
  }
  if (verified) {
    for (const module of imports)
      if (module !== path)
        add(module, 'package-dependency', ownerPath(path), false);
  } else {
    for (const module of imports) {
      if (!(await ifPresent(stat(module)))) continue;
      for (const { specifier } of await scanPackageImports(module, signal)) {
        if (
          !/^(?:\.{1,2}\/|\/)/.test(specifier) ||
          edges.some(
            (edge) => edge.parent === module && edge.specifier === specifier,
          )
        )
          continue;
        const target = resolve(dirname(module), specifier);
        if (await ifPresent(stat(target)))
          add(target, 'definition-module', ownerPath(module), module === path);
      }
    }
  }
  if (value !== undefined) {
    const {
      assets = {},
      fonts = {},
      canvas,
      tracks,
    } = parseVideoDefinition(value);
    const { frameRate, ...settings } = canvas;
    const rate = authoredFrameRate(frameRate);
    const authored = (file: string) => resolve(root, file);
    for (const [id, asset] of Object.entries(assets)) {
      signal?.throwIfAborted();
      const owner = `assets.${id}`;
      if (asset.path)
        add(
          authored(asset.path),
          asset.kind === 'graphic' ? 'graphic-source' : 'media',
          owner,
          true,
        );
      if (asset.kind !== 'graphic') continue;
      const direct = new Set(asset.path ? [authored(asset.path)] : [path]);
      const resources =
        asset.renderer === 'svg' ? asset.fonts : asset.resources;
      for (const [name, resource] of Object.entries(resources ?? {})) {
        const file = authored(resource);
        direct.add(file);
        add(
          file,
          asset.renderer === 'svg' ? 'font' : 'graphic-resource',
          `${owner}.${asset.renderer === 'svg' ? 'fonts' : 'resources'}.${name}`,
          true,
        );
      }
      if ('mediaFrames' in asset)
        for (const [name, sample] of Object.entries(asset.mediaFrames ?? {})) {
          const source = assets[sample.asset]?.path;
          if (source)
            add(
              authored(source),
              'graphic-media-frame',
              `${owner}.mediaFrames.${name}`,
              false,
            );
        }
      if (
        (asset.renderer !== 'react' && asset.renderer !== 'provider') ||
        verified ||
        !asset.path
      )
        continue;
      try {
        await compileGraphic(
          id,
          asset,
          path,
          { ...settings, frameRate: rate },
          ({ path: dependency, kind }) => {
            if (!direct.has(dependency))
              add(
                dependency,
                kind === 'graphic-runtime' ||
                  dependency.includes(sep + 'node_modules' + sep)
                  ? 'graphic-runtime'
                  : 'graphic-dependency',
                owner,
                false,
              );
          },
          signal,
        );
      } catch (error) {
        signal?.throwIfAborted();
        diagnostics.push({
          owner,
          message: errorMessage(error),
        });
      }
    }
    for (const [id, font] of Object.entries(fonts))
      if ('path' in font) add(authored(font.path), 'font', `fonts.${id}`, true);
    for (const [i, track] of tracks.entries())
      for (const [j, clip] of track.clips.entries()) {
        const asset = 'asset' in clip && assets[clip.asset];
        if (!asset || !asset.path) continue;
        add(
          authored(asset.path),
          track.type === 'audio'
            ? 'audio-input'
            : asset.kind === 'graphic'
              ? 'graphic-input'
              : 'picture-input',
          `tracks.${track.id ?? i}.clips.${clip.id ?? j}`,
          false,
        );
      }
  }

  const dependenciesComplete = value !== undefined && diagnostics.length === 0;
  const projectPaths = new Set(entries.keys());
  const cache = videoRecipeCacheDirectory(options.recipeCache);
  for (const artifact of await listDefinitionBuildArtifacts(
    cache,
    path,
    signal,
  )) {
    if (!entries.has(artifact.path)) entries.set(artifact.path, []);
    if (artifact.role) add(artifact.path, artifact.role, artifact.owner, false);
    if (artifact.cacheFingerprint)
      cacheFingerprints.set(artifact.path, artifact.cacheFingerprint);
  }
  const delivery = options.renderReport
    ? await readDeliveryReport(options.renderReport, path, signal)
    : undefined;
  if (
    options.audioFrom !== undefined &&
    (!options.audioFrom.trim() || !delivery?.approvedAudio)
  )
    throw new Error(
      'A replacement audio source requires a render report with an approved audio master.',
    );
  const replacement =
    options.audioFrom && delivery
      ? await checkReplacementAudio(
          path,
          cache,
          delivery,
          resolve(options.audioFrom),
          options,
        )
      : undefined;
  if (delivery) {
    const { reportPath, output, reason } = delivery;
    if (replacement?.status === 'blocked')
      diagnostics.push({
        owner: reportPath,
        code: 'REPLACEMENT_AUDIO_BLOCKED',
        message: replacement.reason,
      });
    if (delivery.approvedAudio)
      add(
        delivery.approvedAudio,
        replacement?.status === 'verified'
          ? 'original-approved-audio'
          : 'approved-audio',
        reportPath,
        true,
      );
    if (replacement)
      add(replacement.path, 'replacement-audio', reportPath, true);
    if (delivery.pictureBaseline)
      add(delivery.pictureBaseline, 'picture-baseline', reportPath, true);
    if (delivery.pictureReport)
      add(delivery.pictureReport, 'picture-baseline-report', reportPath, true);
    add(reportPath, 'render-report', 'render report', true);
    add(output, reason ? 'unverified-export' : 'export', reportPath, false);
    if (reason)
      diagnostics.push({
        owner: reportPath,
        code: 'RENDER_REPORT_OUTPUT_UNVERIFIABLE',
        reason,
        message: `Cannot verify '${output}'. Check that the original export and its matching report are available.`,
      });
  }

  const roots = [
    ...new Set((options.artifactRoots ?? []).map((path) => resolve(path))),
  ].sort();
  for (const root of roots) {
    if (!(await ifPresent(lstat(root)))?.isDirectory())
      throw new Error(`Artifact root '${root}' must be a directory.`);
    for await (const { path, info } of artifacts(root, signal)) {
      if (!entries.has(path)) entries.set(path, []);
      if (basename(path) !== 'result.json' || !info.isFile()) continue;
      const directory = dirname(path);
      const key = basename(directory);
      if (!/^[a-f0-9]{64}(?:\.[a-f0-9]{64})?$/.test(key)) continue;
      const matches = [];
      for (const name of (await readdir(directory)).sort()) {
        const format = /^media\.(mkv|nut|mov|mp4|png|wav|flac)$/.exec(
          name,
        )?.[1];
        if (!format) continue;
        const entry = await readMediaEntry(directory, key, format, signal, {
          fingerprints: cacheFingerprints,
        });
        if (entry) matches.push(entry);
      }
      if (matches.length === 1) {
        for (const { name, role, identity, sha256 } of matches[0]!.artifacts) {
          const artifact = join(directory, name);
          cacheFingerprints.set(artifact, { identity, sha256 });
          add(
            artifact,
            role,
            ownerPath(role === 'cache-manifest' ? root : path),
            false,
          );
        }
      }
    }
  }

  const files = new Map<
    string,
    {
      resolvedPath: string;
      paths: string[];
      status: 'present' | 'missing' | 'not-file' | 'unreadable';
      bytes?: number;
      references: Reference[];
    }
  >();
  const projectFiles = new Set<string>();
  const renderFiles = new Set<string>();
  const renderInputs = [];
  for (const path of [...entries.keys()].sort()) {
    signal?.throwIfAborted();
    const references = entries.get(path)!;
    const inputs = references.filter(({ role }) => renderRoles.has(role));
    const { resolvedPath, status, bytes } = await inspectDependencyPath(
      path,
      inputs.length > 0,
      references.some(({ role }) => isDeliveryRole(role)),
    );
    if (projectPaths.has(path)) projectFiles.add(resolvedPath);
    const record = files.get(resolvedPath) ?? {
      resolvedPath,
      paths: [],
      status,
      ...(bytes !== undefined && { bytes }),
      references: [],
    };
    record.paths.push(ownerPath(path));
    for (const { role } of inputs) {
      const required = role !== 'original-approved-audio';
      if (required) renderFiles.add(resolvedPath);
      renderInputs.push({ path, status: record.status, required, role });
      if (delivery && record.status !== 'present' && required)
        diagnostics.push({
          owner: delivery.reportPath,
          code: 'RENDER_INPUT_UNAVAILABLE',
          message: `Cannot repeat the render. '${path}' is ${record.status}.`,
        });
    }
    const fingerprint = cacheFingerprints.get(path);
    record.references.push(
      ...references.filter(
        ({ role }) =>
          (role !== 'cache-media' &&
            (role !== 'cache-manifest' || !fingerprint)) ||
          fingerprint?.identity === videoInputIdentity(path),
      ),
    );
    files.set(resolvedPath, record);
  }
  const requiredFiles = new Set([...projectFiles, ...renderFiles]);
  const inventory = [...files.values()].map((item) => {
    const roles = item.references.length
      ? [...new Set(item.references.map(({ role }) => role))].sort()
      : ['unclassified'];
    const classification = roles.some(isDeliveryRole)
      ? 'delivery'
      : roles.every(
            (role) => role === 'cache-manifest' || role === 'cache-media',
          )
        ? 'regenerable-cache'
        : roles.includes('unclassified')
          ? 'unclassified'
          : 'dependency';
    return {
      ...item,
      relativePath: item.paths[0]!,
      roles,
      purposes: [
        ...(projectFiles.has(item.resolvedPath) ? ['project-input'] : []),
        ...(renderFiles.has(item.resolvedPath) ? ['render-input'] : []),
        ...(roles.some(
          (role) =>
            isDeliveryRole(role) ||
            role === 'render-report' ||
            role === 'original-approved-audio' ||
            role === 'picture-baseline-report',
        )
          ? ['delivery-evidence']
          : []),
        ...(classification === 'regenerable-cache'
          ? ['regenerable-cache']
          : []),
        ...(classification === 'unclassified' ? ['unclassified'] : []),
      ],
      classification,
      regenerable: classification === 'regenerable-cache',
      references: [
        ...new Map(
          item.references.map((ref) => [JSON.stringify(ref), ref]),
        ).values(),
      ],
    };
  });
  const byteTotals = {
    regenerableCache: 0,
    deliveries: 0,
    unclassified: 0,
    dependencies: 0,
  };
  const unavailableInputs = inventory
    .filter(
      ({ status, resolvedPath }) =>
        status !== 'present' && requiredFiles.has(resolvedPath),
    )
    .map(({ resolvedPath }) => resolvedPath);
  const unavailableOrUnverifiedOutputs = inventory.filter(
    ({ status, roles }) =>
      roles.includes('unverified-export') ||
      (status !== 'present' && roles.some(isDeliveryRole)),
  );
  for (const { classification, bytes = 0 } of inventory) {
    if (classification === 'regenerable-cache')
      byteTotals.regenerableCache += bytes;
    else if (classification === 'delivery') byteTotals.deliveries += bytes;
    else if (classification === 'unclassified')
      byteTotals.unclassified += bytes;
    else byteTotals.dependencies += bytes;
  }
  const cleanupPlan =
    options.cleanupPlan &&
    (await planRecipeCleanup(
      cache,
      path,
      inventory,
      dependenciesComplete && diagnostics.length === 0,
      cacheFingerprints,
      options.params,
      signal,
      options.closeout
        ? {
            delivery:
              delivery && replacement?.status === 'verified'
                ? { ...delivery, replacementAudio: replacement.path }
                : delivery,
            missingInputs: unavailableInputs,
            requiredFiles: inventory
              .filter(
                ({ resolvedPath, roles }) =>
                  requiredFiles.has(resolvedPath) ||
                  resolvedPath === delivery?.output ||
                  resolvedPath === delivery?.reportPath ||
                  roles.includes('export'),
              )
              .map(({ resolvedPath, status }) => ({
                path: resolvedPath,
                identity:
                  status === 'present'
                    ? (videoInputIdentity(resolvedPath) ?? null)
                    : null,
              }))
              .sort((a, b) => a.path.localeCompare(b.path)),
          }
        : undefined,
    ));
  if (replacement?.status === 'verified')
    assertSourceIdentity(
      replacement.path,
      replacement.identity,
      'replacement audio verification',
    );
  return {
    inspectionVersion: 1,
    definitionPath: path,
    definitionEvaluated: value !== undefined,
    projectRoot: root,
    artifactRoots: roots,
    files: inventory,
    ...(delivery && {
      renderInputs,
      recordedRenderMissingInputs: renderInputs
        .filter(
          (input) =>
            input.role !== 'replacement-audio' && input.status !== 'present',
        )
        .map((input) => input.path),
      ...(replacement && { replacementAudio: replacement }),
    }),
    summary: {
      requiredInputs: {
        status: unavailableInputs.length
          ? 'unavailable'
          : dependenciesComplete && replacement?.status !== 'blocked'
            ? 'available'
            : 'unknown',
        unavailableCount: unavailableInputs.length,
      },
      historicalOutputs: {
        unavailableOrUnverifiedCount: unavailableOrUnverifiedOutputs.length,
      },
    },
    byteTotals,
    diagnostics,
    ...(cleanupPlan && { cleanupPlan }),
  };
}

const recipeKey = /^[a-f0-9]{64}$/;
type CacheFile = { name: string; identity: string; bytes: number };
const pathMissing = (error: unknown) =>
  error instanceof Error &&
  'code' in error &&
  (error.code === 'ENOENT' || error.code === 'ENOTDIR');

async function resolveLegacyInput(path: string, signal?: AbortSignal) {
  if (resolve(path) !== path) return;
  for (let ancestor = path; ; ancestor = dirname(ancestor)) {
    signal?.throwIfAborted();
    try {
      await lstat(ancestor);
    } catch (error) {
      if (!pathMissing(error) || dirname(ancestor) === ancestor) return;
      continue;
    }
    const physical = await realpath(ancestor).catch(() => undefined);
    if (physical)
      return {
        path: resolve(physical, relative(ancestor, path)),
        missing: ancestor !== path,
      };
    return;
  }
}

async function planRecipeCleanup(
  cache: string,
  definition: string,
  inventory: readonly {
    resolvedPath: string;
    classification: string;
    bytes?: number;
  }[],
  dependenciesComplete: boolean,
  cacheFingerprints: ReadonlyMap<string, MediaFingerprint>,
  params?: unknown,
  signal?: AbortSignal,
  closeout?: {
    delivery:
      | (Awaited<ReturnType<typeof readDeliveryReport>> & {
          replacementAudio?: string;
        })
      | undefined;
    missingInputs: string[];
    requiredFiles: CloseoutRequiredFile[];
  },
) {
  const delivery = closeout?.delivery;
  const verifiedDelivery =
    delivery?.definitionVerified && delivery.reason === undefined
      ? delivery
      : undefined;
  const root = (await ifPresent(realpath(cache))) ?? cache;
  const keyFor = (path: string) => {
    const [key] = relative(root, path).split(sep);
    return key && recipeKey.test(key) ? key : undefined;
  };
  const recorded = new Map<
    string,
    { owners: Set<string>; formats: Set<string>; completed: boolean }
  >();
  type ReceiptDiagnostic = {
    path: string;
    shape: 'current' | 'legacy' | 'unverified';
    status: 'clear' | 'protects-entries' | 'blocking';
    reason: string;
    state?: 'compiled' | 'failed' | 'compiling';
    recipeKeys?: string[];
    inputs?: string[];
    missingExternalInputs?: string[];
  };
  const receiptDiagnostics: ReceiptDiagnostic[] = [];
  const protectedKeys = new Set<string>();
  const legacyKeys = new Set<string>();
  const deliveryKeys = new Set<string>();
  const currentKeys = new Set<string>();
  const currentSteps: RecipePlanStep[] = [];
  const rebuildStages: RebuildStage[] = [];
  let currentBuildError: string | undefined;
  if (dependenciesComplete) {
    try {
      await compileVideoInput(definition, {
        params,
        signal,
        ...(delivery?.quality && { quality: delivery.quality }),
        processing: { cacheDirectory: root },
        recipePlan: {
          steps: currentSteps,
          pendingSources: new Map(),
          ...(closeout && { captureRebuildEvidence: true, rebuildStages }),
        },
      });
    } catch (error) {
      signal?.throwIfAborted();
      currentBuildError = errorMessage(error);
    }
  }
  const unknownSteps = new Set<string>();
  for (const { key, assetId, step } of currentSteps)
    if (key) currentKeys.add(key);
    else unknownSteps.add(JSON.stringify([assetId, step]));
  const completed: Array<Parameters<typeof closeoutProof>[2][number]> = [];
  const recordedInputs = new Map<string, string[]>();
  for await (const record of readCompileReceipts(root, signal)) {
    const { path, shape } = record;
    if (shape === 'unverified') {
      receiptDiagnostics.push({
        path,
        shape,
        status: 'blocking',
        reason: record.reason,
      });
      continue;
    }

    const { receipt } = record;
    const { state } = receipt;
    if (state === 'compiling') {
      receiptDiagnostics.push({
        path,
        shape,
        state,
        status: 'blocking',
        reason: 'compilation-in-progress-or-interrupted',
      });
    }
    if (shape === 'legacy') {
      if (state === 'compiling') continue;
      const keys = new Set(receipt.steps.map(({ key }) => key));
      const unresolved = new Set<string>();
      const missingExternal = new Set<string>();
      for (const { path: input } of receipt.inputs) {
        signal?.throwIfAborted();
        const direct = keyFor(input);
        if (direct) keys.add(direct);
        const physical = await resolveLegacyInput(input, signal);
        if (!physical) {
          unresolved.add(input);
          continue;
        }
        const key = keyFor(physical.path);
        if (key) keys.add(key);
        if (physical.missing && !direct && !key) {
          const fromRoot = relative(root, physical.path);
          if (
            fromRoot === '..' ||
            fromRoot.startsWith('..' + sep) ||
            isAbsolute(fromRoot)
          )
            missingExternal.add(input);
          else unresolved.add(input);
        }
      }
      for (const key of keys) legacyKeys.add(key);
      const outcome: Pick<ReceiptDiagnostic, 'status' | 'reason'> =
        unresolved.size
          ? { status: 'blocking', reason: 'unresolved-legacy-input-references' }
          : keys.size
            ? { status: 'protects-entries', reason: 'legacy-cache-references' }
            : {
                status: 'clear',
                reason: 'legacy-terminal-without-cache-references',
              };
      receiptDiagnostics.push({
        path,
        shape,
        state,
        ...outcome,
        ...(keys.size && { recipeKeys: [...keys].sort() }),
        ...(unresolved.size && { inputs: [...unresolved].sort() }),
        ...(missingExternal.size && {
          missingExternalInputs: [...missingExternal].sort(),
        }),
      });
      continue;
    }
    const { definition: owner } = record.receipt;
    const ours = owner === definition;
    if (closeout && ours && state === 'compiled')
      completed.push({
        path,
        inputs: record.receipt.inputs,
        steps: record.receipt.steps,
      });
    const retainsMedia =
      ours && (await buildRetainsRecipeMedia(dirname(path), signal));
    for (const { key, format, assetId, step } of receipt.steps) {
      if (retainsMedia) deliveryKeys.add(key);
      if (ours && unknownSteps.has(JSON.stringify([assetId, step])))
        currentKeys.add(key);
      const recipe = recorded.get(key) ?? {
        owners: new Set<string>(),
        formats: new Set<string>(),
        completed: false,
      };
      if (ours && receipt.state === 'compiled') recipe.completed = true;
      recipe.owners.add(owner);
      recipe.formats.add(format);
      recorded.set(key, recipe);
    }
    for (const { path: input } of receipt.inputs) {
      const receipts = recordedInputs.get(input) ?? [];
      receipts.push(path);
      recordedInputs.set(input, receipts);
    }
  }
  const incompleteReceipts = receiptDiagnostics
    .filter(({ status }) => status === 'blocking')
    .map(({ path }) => path);
  const unreadableBuildInputs: string[] = [];
  for (const [path, receipts] of recordedInputs) {
    signal?.throwIfAborted();
    const direct = keyFor(path);
    const physical = direct
      ? undefined
      : await realpath(path).catch((error: unknown) => {
          if (pathMissing(error)) return;
          unreadableBuildInputs.push(path);
          for (const receipt of receipts)
            receiptDiagnostics.push({
              path: receipt,
              shape: 'current',
              status: 'blocking',
              reason: 'unreadable-build-input',
              inputs: [path],
            });
        });
    const key = direct ?? (physical && keyFor(physical));
    if (key) protectedKeys.add(key);
  }
  const protectedFile = ({ classification }: (typeof inventory)[number]) =>
    classification === 'delivery' || classification === 'dependency';
  for (const file of inventory) {
    const key = keyFor(file.resolvedPath);
    if (key && protectedFile(file)) protectedKeys.add(key);
  }

  type Item = {
    path: string;
    bytes: number | null;
    reason: string;
    referencedBy?: string[];
    rebuild?: ReturnType<typeof closeoutProof>;
    rebuildImpact?: string;
  };
  const keep: Item[] = [];
  const eligible: (Item & { bytes: number; files: CacheFile[] })[] = [];
  const uncertain: Item[] = [];
  const names = (await ifPresent(readdir(root)))?.sort() ?? [];
  const ownershipComplete =
    dependenciesComplete &&
    currentBuildError === undefined &&
    !incompleteReceipts.length &&
    !unreadableBuildInputs.length;
  const byDefinition = new Map<
    string,
    { definitionPath: string; exclusiveBytes: number; sharedBytes: number }
  >();
  let unownedBytes = 0;
  let totalBytes = 0;
  const scanned = new Set<string>();
  for (const key of names.filter((name) => recipeKey.test(name))) {
    const path = join(root, key);
    const info = await ifPresent(lstat(path));
    if (!info) continue;
    scanned.add(key);
    let bytes = 0;
    for await (const file of artifacts(path, signal))
      if (file.info.isFile()) bytes += file.info.size;
    const recipe = recorded.get(key);
    const referencedBy = [...(recipe?.owners ?? [])].sort();
    totalBytes += bytes;
    if (!referencedBy.length) unownedBytes += bytes;
    const bucket = referencedBy.length === 1 ? 'exclusiveBytes' : 'sharedBytes';
    for (const definitionPath of referencedBy) {
      const usage = byDefinition.get(definitionPath) ?? {
        definitionPath,
        exclusiveBytes: 0,
        sharedBytes: 0,
      };
      usage[bucket] += bytes;
      byDefinition.set(definitionPath, usage);
    }
    const rebuild = closeout
      ? closeoutProof(currentSteps, key, completed, rebuildStages)
      : undefined;
    const item = { path, bytes, referencedBy, ...(rebuild && { rebuild }) };
    const keepReason = protectedKeys.has(key)
      ? 'contains-project-input-or-delivery'
      : referencedBy.some((owner) => owner !== definition)
        ? 'referenced-by-another-timeline'
        : !closeout && deliveryKeys.has(key)
          ? 'referenced-by-delivery-or-render-attempt'
          : !closeout && currentKeys.has(key)
            ? 'referenced-by-current-timeline'
            : legacyKeys.has(key)
              ? 'referenced-by-legacy-build'
              : undefined;
    if (keepReason) {
      keep.push({ ...item, reason: keepReason });
      continue;
    }

    const [format, extra] = recipe?.formats ?? [];
    let files: CacheFile[] | undefined;
    let uncertainReason: string | undefined;
    if (!referencedBy.length) uncertainReason = 'no-build-ownership-record';
    else if (!ownershipComplete)
      uncertainReason = 'incomplete-dependency-or-build-records';
    else if (closeout && !verifiedDelivery)
      uncertainReason = 'no-verified-delivery-for-this-timeline';
    else if (
      closeout &&
      (closeout.missingInputs.length ||
        closeout.requiredFiles.some(({ identity }) => !identity) ||
        !rebuild?.verified ||
        !recipe?.completed)
    )
      uncertainReason = 'rebuild-inputs-or-recipe-not-verified';
    else if (await ifPresent(lstat(mediaStageDirectory(root, key))))
      uncertainReason = 'cache-staging-directory-present';
    else if (
      !info.isDirectory() ||
      !format ||
      extra ||
      !(files = await verifiedCleanupFiles(
        path,
        key,
        format,
        cacheFingerprints,
        signal,
      ))
    )
      uncertainReason = 'unverified-cache-directory';
    if (uncertainReason) uncertain.push({ ...item, reason: uncertainReason });
    else if (files)
      eligible.push({
        ...item,
        files,
        bytes: files.reduce((sum, file) => sum + file.bytes, 0),
        ...(closeout && {
          rebuildImpact: 'regenerate-listed-recipe-steps-on-next-render',
        }),
        reason: closeout
          ? 'rebuildable-cache-owned-by-delivered-timeline'
          : 'verified-unused-cache-owned-by-this-timeline',
      });
  }
  const buildReceipts = buildReceiptsDirectory(root) + sep;
  for (const file of inventory) {
    if (scanned.has(keyFor(file.resolvedPath) ?? '')) continue;
    const item = { path: file.resolvedPath, bytes: file.bytes ?? null };
    if (protectedFile(file) || file.resolvedPath.startsWith(buildReceipts))
      keep.push({ ...item, reason: 'project-file-delivery-or-build-record' });
    else uncertain.push({ ...item, reason: 'outside-recipe-ownership-scope' });
  }
  const closeoutEvidence = closeout && {
    mode: 'project-closeout' as const,
    disposition: 'trash' as const,
    delivery: verifiedDelivery ?? null,
    blocked: !verifiedDelivery
      ? 'no-verified-delivery-for-this-timeline'
      : closeout.missingInputs.length ||
          currentBuildError ||
          closeout.requiredFiles.some(({ identity }) => !identity)
        ? 'rebuild-inputs-or-recipe-not-verified'
        : !ownershipComplete
          ? 'incomplete-dependency-or-build-records'
          : null,
    missingInputs: closeout.missingInputs,
    requiredFiles: closeout.requiredFiles,
    rebuildStages: rebuildStages.sort(
      (a, b) => a.assetId.localeCompare(b.assetId) || a.step - b.step,
    ),
    rebuildRoots: currentSteps
      .filter(
        ({ rebuildEvidence }) =>
          rebuildEvidence && !rebuildEvidence.upstreamKey,
      )
      .map(({ assetId, step, key, format, rebuildEvidence }) => ({
        assetId,
        step,
        key,
        format,
        rebuildEvidence,
      }))
      .sort((a, b) => a.assetId.localeCompare(b.assetId) || a.step - b.step),
  };
  return {
    planVersion: 1,
    planId: hashJson([
      definition,
      root,
      eligible,
      ...(closeoutEvidence ? [closeoutEvidence] : []),
    ]),
    ...closeoutEvidence,
    recipeCache: root,
    recipeUsage: {
      totalBytes,
      unownedBytes,
      byDefinition: [...byDefinition.values()].sort((a, b) =>
        a.definitionPath.localeCompare(b.definitionPath),
      ),
    },
    incompleteReceipts,
    unreadableBuildInputs,
    receiptDiagnostics,
    ...(currentBuildError && { currentBuildError }),
    keep,
    eligible,
    eligibleBytes: eligible.reduce((total, item) => total + item.bytes, 0),
    uncertain,
  };
}

async function verifiedCleanupFiles(
  path: string,
  key: string,
  format: string,
  fingerprints: ReadonlyMap<string, MediaFingerprint>,
  signal?: AbortSignal,
): Promise<CacheFile[] | undefined> {
  const entry = await readMediaEntry(path, key, format, signal, {
    fingerprints,
  });
  if (
    !entry ||
    entry.artifacts.some(({ links }) => links !== 1) ||
    !(await ifPresent(hasOnlyMediaArtifacts(path, entry)))
  )
    return;
  return entry.artifacts.map(({ name, bytes, identity }) => ({
    name,
    bytes,
    identity,
  }));
}

export async function applyVideoCleanup(
  file: string,
  options: Options & { planId: string; dryRun?: boolean | undefined },
) {
  const { signal, planId, dryRun = false } = options;
  const inspect = () =>
    inspectVideoDependencies(file, { ...options, cleanupPlan: true });
  const initial = await inspect();
  const result = async (inspection: Awaited<ReturnType<typeof inspect>>) => {
    const plan = inspection.cleanupPlan!;
    const base = {
      event: 'dependency-cleanup',
      definitionPath: inspection.definitionPath,
      planId,
      currentPlanId: plan.planId,
      eligibleBytes: plan.eligibleBytes,
      ...(dryRun && {
        receiptDiagnostics: plan.receiptDiagnostics,
        uncertain: plan.uncertain,
      }),
    };
    if (options.closeout) {
      const closeout = {
        ...base,
        disposition: 'trash',
        moved: [],
        movedBytes: 0,
        permanentlyReclaimedBytes: 0,
      };
      if (plan.planId !== planId)
        return { ...closeout, status: 'plan-changed' };
      if (plan.blocked)
        return {
          ...closeout,
          status: 'closeout-blocked',
          reason: plan.blocked,
        };
      if (
        plan.delivery &&
        videoInputIdentity(plan.delivery.output) !==
          plan.delivery.observedIdentity
      )
        return { ...closeout, status: 'plan-changed' };
      if (dryRun)
        return { ...closeout, status: 'dry-run', wouldMove: plan.eligible };
      const required = plan.requiredFiles ?? [];
      if (
        required.some(
          ({ path, identity }) =>
            !identity || videoInputIdentity(path) !== identity,
        )
      )
        return { ...closeout, status: 'plan-changed' };
      const moved: { path: string; bytes: number }[] = [];
      const skipped: { path: string; reason: string }[] = [];
      for (const { path, files, bytes } of plan.eligible) {
        signal?.throwIfAborted();
        const error = nativeKernels().trashReviewedCacheEntry(path, files);
        if (error) skipped.push({ path, reason: error });
        else moved.push({ path, bytes });
      }
      const affected = new Set(
        plan.eligible.flatMap(
          ({ rebuild }) => rebuild?.chains.map(({ assetId }) => assetId) ?? [],
        ),
      );
      const affectedStages = (stages: readonly RebuildStage[] = []) =>
        stages.filter(({ assetId }) => affected.has(assetId));
      const verification = await inspect()
        .then((after) => {
          const next = after.cleanupPlan!;
          const inputs = verifyCloseoutInputs(
            required,
            next.requiredFiles ?? [],
          );
          const deliveryVerified =
            !!next.delivery &&
            next.delivery.observedIdentity === plan.delivery?.observedIdentity;
          const rebuildDependenciesVerified =
            !next.blocked &&
            after.summary.requiredInputs.status === 'available' &&
            hashJson(next.rebuildRoots ?? []) ===
              hashJson(plan.rebuildRoots ?? []) &&
            (!plan.eligible.length ||
              verifyRebuildStages(
                affectedStages(plan.rebuildStages),
                affectedStages(next.rebuildStages),
              ));
          return {
            verified:
              inputs.verified &&
              deliveryVerified &&
              rebuildDependenciesVerified,
            inputs,
            deliveryVerified,
            rebuildDependenciesVerified,
            blocked: next.blocked ?? null,
          };
        })
        .catch((error: unknown) => ({
          verified: false,
          rebuildDependenciesVerified: false,
          error: errorMessage(error),
        }));
      return {
        ...closeout,
        status:
          skipped.length || !verification.verified ? 'partial' : 'applied',
        moved,
        movedBytes: moved.reduce((total, { bytes }) => total + bytes, 0),
        skipped,
        verification,
      };
    }
    if (plan.planId !== planId)
      return {
        ...base,
        status: 'plan-changed',
        removedBytes: 0,
        removed: [],
        skipped: [],
      };
    if (dryRun)
      return {
        ...base,
        status: 'dry-run',
        removedBytes: 0,
        wouldRemove: plan.eligible,
        removed: [],
        skipped: [],
      };
    const removed: { path: string; bytes: number }[] = [];
    const skipped: { path: string; reason: string; retainedPath?: string }[] =
      [];
    let removedBytes = 0;
    for (const item of plan.eligible) {
      signal?.throwIfAborted();
      const stage = await mkdtemp(join(plan.recipeCache, '.cleanup-'));
      try {
        const {
          removedBytes: bytes,
          error,
          retainedPath,
        } = nativeKernels().removeReviewedCacheEntry(
          item.path,
          stage,
          item.files,
        );
        if (error)
          skipped.push({
            path: item.path,
            reason: error,
            ...(retainedPath && { retainedPath }),
          });
        if (bytes) removed.push({ path: item.path, bytes });
        removedBytes += bytes;
      } finally {
        await rmdir(stage).catch(() => {});
      }
    }
    return {
      ...base,
      status: skipped.length ? 'partial' : 'applied',
      removed,
      removedBytes,
      skipped,
    };
  };
  const plan = initial.cleanupPlan!;
  if (dryRun || planId !== plan.planId || !plan.eligible.length)
    return result(initial);
  const release = await fileLease(
    recipeCleanupLeasePath(plan.recipeCache),
    signal,
    false,
    'exclusive',
  );
  if (!release)
    return {
      event: 'dependency-cleanup',
      status: 'cache-in-use',
      definitionPath: initial.definitionPath,
      planId,
      ...(options.closeout
        ? { disposition: 'trash', movedBytes: 0, permanentlyReclaimedBytes: 0 }
        : { removedBytes: 0 }),
    };
  try {
    return await result(await inspect());
  } finally {
    release();
  }
}
