import { errorMessage, indexById, type VideoMixEdit } from '@opencut/shared';
import { SourceChangedError } from '@opencut/media';
import { realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  checkpointCompilation,
  inspectBuildCheckpoint,
  prepareVideoBuild,
} from './video-build.js';
import {
  checkPackagedBackends,
  packageEntryName,
  verifyPackageContents,
} from './video-package-format.js';
import { inspectAssetRecipes } from './video-assets.js';
import { checkGraphicAudio } from './graphic-audio.js';
import {
  authoredAssetClipIds,
  compileDeclaredTimeline,
  compileDefinition,
} from './video-compiler.js';
import { compileVideoGraphics, graphicBundleKeys } from './video-graphics.js';
import {
  isVideoDefinitionPath,
  parseVideoDefinition,
  validateVideoParameters,
  failDefinition,
  type ParsedVideoDefinition,
  type VideoParameters,
} from './video-definition.js';
import type { CompilationOptions, CompiledVideo } from './video-compiler.js';
import { createTimelineInspector, previewFrameIndex } from './inspection.js';
import type { PreviewPosition } from './video-preview.js';
import { identifyVideoInput, videoInputIdentity } from './video-input.js';
import type { VideoInput } from './video-input.js';
import { fingerprintFile, hashJson } from './video-integrity.js';
import { projectCache } from './studio.js';
import { processingSettings } from './video-processing.js';
import type { VideoProcessingProgress } from './video-processing.js';
import { readIsolatedDefinitionScript } from './video-script.js';
import type { ScriptImport } from './video-script.js';

export type VideoCompileOptions = Pick<
  CompilationOptions,
  | 'signal'
  | 'preview'
  | 'processing'
  | 'quality'
  | 'musicSelection'
  | 'delivery'
> & {
  params?: unknown;
  audioMixEdit?: VideoMixEdit | undefined;
};

type InputOptions = CompilationOptions &
  VideoCompileOptions & {
    checkpoint?: boolean;
    authoredPaths?: Set<string> | undefined;
    scriptWorker?: { maxOldGenerationSizeMb?: number };
    batch?: NonNullable<VideoBuild['batch']>;
    resolveMusicSelection?: (
      comparison: ParsedVideoDefinition['musicComparison'],
    ) => CompilationOptions['musicSelection'];
  };

export interface VideoBuild {
  readonly graphics?: Readonly<Record<string, string>>;
  readonly batch?: {
    readonly variant: string;
    readonly maxTemporaryBytes: number;
    readonly maxNativeBytes: number;
  };
  readonly definition: {
    readonly path: string;
    readonly sha256: string;
    readonly compositionSha256: string;
  };
  readonly params?: VideoParameters;
  readonly processing: {
    readonly directory: string;
    readonly concurrency: number;
    readonly limits: Readonly<ReturnType<typeof processingSettings>['limits']>;
    readonly steps: readonly Readonly<
      Pick<VideoProcessingProgress, 'assetId' | 'step' | 'key'>
    >[];
  };
}

export function compileVideo(
  file: string,
  options: VideoCompileOptions = {},
): Promise<CompiledVideo> {
  return compileVideoInput(file, { ...options, checkpoint: true });
}

export async function compileVideoInput(
  file: string,
  controls: InputOptions,
): Promise<CompiledVideo> {
  const { input, options } = await readBuildInput(file, controls);
  if (options.authoredPaths) {
    for (const { path } of input.sources.values())
      options.authoredPaths.add(path);
    for (const font of Object.values(input.definition.fonts ?? {}))
      if ('path' in font)
        options.authoredPaths.add(resolve(dirname(input.path), font.path));
  }
  const compile = (settings: InputOptions) =>
    compileResolvedVideo(input, settings);
  if (!options.checkpoint && !options.batch) return compile(options);
  const build = await prepareVideoBuild(input, options);
  return checkpointCompilation(build, options.signal, (record) =>
    compile({ ...options, recovery: { record, sources: build.files } }),
  );
}

export function targetProcessing(
  file: string,
  processing: VideoCompileOptions['processing'],
) {
  return processing?.cacheDirectory
    ? processing
    : { ...processing, cacheDirectory: projectCache(file) };
}

async function readBuildInput(file: string, options: InputOptions) {
  const input = await prepareEvaluatedVideo(
    await evaluateVideoInput(file, options),
    options,
  );
  options = {
    ...options,
    processing: targetProcessing(input.path, options.processing),
  };
  if (options.resolveMusicSelection)
    options = {
      ...options,
      musicSelection: options.resolveMusicSelection(
        input.definition.musicComparison,
      ),
    };
  return { input, options };
}

export async function evaluateVideoInput(file: string, options: InputOptions) {
  const sources = new Map<string, VideoInput>();
  const record = (source: VideoInput) => {
    const previous = sources.get(source.path);
    if (
      !previous ||
      (previous.identity === source.identity && source.fingerprint)
    )
      sources.set(source.path, source);
    options.inputs?.record(source);
  };
  const { path, value, params, verified, packagedGraphics } =
    await readVideoInput(file, options, record);
  const definition = parseVideoDefinition(value);
  checkGraphicAudio(definition);
  return {
    path,
    definition,
    params,
    verified,
    sources,
    record,
    packagedGraphics,
  };
}

export async function prepareEvaluatedVideo(
  input: Awaited<ReturnType<typeof evaluateVideoInput>>,
  options: InputOptions,
) {
  const {
    path,
    definition,
    params,
    verified,
    sources,
    record,
    packagedGraphics,
  } = input;
  const graphics = await compileVideoGraphics(
    path,
    definition,
    record,
    options.signal,
    packagedGraphics,
  );
  return {
    path,
    definition,
    params,
    verified,
    sources,
    graphics,
  };
}

export async function compileResolvedVideo(
  input: Awaited<ReturnType<typeof prepareEvaluatedVideo>>,
  options: InputOptions,
) {
  const { path, definition, params, sources, graphics } = input;
  if (
    !options.batch &&
    params === undefined &&
    !graphics.size &&
    !definition.musicComparison
  )
    return compileDefinition(input, options);
  const sha256 = await hashDefinition(
    path,
    sources,
    options.signal,
    options.recovery?.sources,
  );
  const { directory, concurrency, limits } = processingSettings(
    options.processing ?? {},
  );
  return compileDefinition(input, options, (steps) => ({
    ...(graphics.size && {
      graphics: Object.fromEntries(graphicBundleKeys(graphics)),
    }),
    definition: {
      path,
      sha256,
      compositionSha256: hashJson(definition),
    },
    ...(params !== undefined && { params }),
    ...(options.batch && { batch: options.batch }),
    processing: {
      directory,
      concurrency,
      limits,
      steps,
    },
  }));
}

export async function inspectDeclaredTimeline(
  file: string,
  position: PreviewPosition,
  options: Pick<VideoCompileOptions, 'params' | 'signal'> = {},
) {
  return (await inspectDeclaredPositions(file, [position], options))[0]!;
}

export async function inspectDeclaredPositions(
  file: string,
  positions: readonly PreviewPosition[],
  options: Pick<VideoCompileOptions, 'params' | 'signal'> = {},
) {
  const { path, value } = await readVideoInput(file, options);
  const definition = parseVideoDefinition(value);
  checkGraphicAudio(definition);
  const project = await compileDeclaredTimeline({ path, definition }, options);
  const clips = indexById(project.clips);
  const inspect = createTimelineInspector(project, path);
  return positions.map((position) => {
    const report = inspect(
      previewFrameIndex(position, project.settings.frameRate),
    );
    const annotate = (clip: (typeof report.activeClips)[number]) => {
      const asset = clip.assetId
        ? definition.assets?.[clip.assetId]
        : undefined;
      return {
        ...clip,
        declared: {
          sourceTime: clip.sourceTime,
          visual: clips.get(clip.id)?.visual ?? null,
          ...(asset &&
            asset.kind !== 'graphic' && {
              sourcePath: resolve(dirname(path), asset.path),
              ...(asset.recipe && { recipe: asset.recipe }),
            }),
        },
        resolved: null,
      };
    };
    return {
      ...report,
      mode: 'metadata-only',
      evidence: {
        timeline: 'declared',
        media: 'unavailable',
        graphics: 'unavailable',
      },
      declaredTimeline: {
        tracks: project.tracks,
        clips: project.clips,
        transitions: project.transitions,
      },
      activeClips: report.activeClips.map(annotate),
      visualClips: report.visualClips.map(annotate),
      audioClips: report.audioClips.map(annotate),
      mixingSources: report.mixingSources.map(annotate),
    };
  });
}

export async function compileCachedVideo(
  file: string,
  options: VideoCompileOptions = {},
) {
  const pendingSources = new Map<string, string>();
  const video = await compileVideoInput(file, {
    ...options,
    recipePlan: { pendingSources, steps: [] },
  });
  if (pendingSources.size)
    failDefinition(
      `Preflight requires existing processed media for ${[...pendingSources.values()].join(', ')}. Run the revision without --preflight to process these recipes.`,
    );
  return video;
}

export type VideoBuildInspection = Awaited<
  ReturnType<typeof inspectVideoBuild>
>;

export async function inspectVideoBuild(
  file: string,
  controls: VideoCompileOptions = {},
) {
  const { input, options } = await readBuildInput(file, controls);
  const build = await prepareVideoBuild(input, options);
  return inspectBuildCheckpoint(build, options.signal);
}

export async function inspectDefinitionHashes(
  file: string,
  options: Pick<VideoCompileOptions, 'signal' | 'params'>,
) {
  const input = await evaluateVideoInput(file, options);
  const compositionSha256 = hashJson(input.definition);
  try {
    await prepareEvaluatedVideo(input, options);
    const sha256 = await hashDefinition(
      input.path,
      input.sources,
      options.signal,
    );
    return { compositionSha256, sha256 };
  } catch (error) {
    options.signal?.throwIfAborted();
    return { compositionSha256, error: errorMessage(error) };
  }
}

async function hashDefinition(
  path: string,
  sources: ReadonlyMap<string, VideoInput>,
  signal?: AbortSignal,
  saved?: ReadonlyMap<string, Awaited<ReturnType<typeof fingerprintFile>>>,
) {
  const dependencies = new Map<string, string>();
  for (const input of sources.values()) {
    if (!input.identity) continue;
    const physical = await realpath(input.path);
    const cached = saved?.get(physical);
    const digest =
      cached?.identity === input.identity
        ? cached
        : await fingerprintFile(physical, signal);
    const observed = videoInputIdentity(input.path);
    if (digest.identity !== input.identity || observed !== input.identity) {
      const error = new SourceChangedError(
        input.path,
        'definition fingerprinting',
        input.identity,
        observed,
      );
      await error.compareContent(input.fingerprint, signal);
      throw error;
    }
    dependencies.set(physical, digest.sha256);
  }
  const root = dependencies.get(path);
  dependencies.delete(path);
  const imports = [...dependencies]
    .map(([file, digest]) => [relative(dirname(path), file), digest] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return hashJson([root, imports]);
}

export async function inspectVideoRecipes(
  file: string,
  {
    signal,
    params,
    quality,
  }: Pick<VideoCompileOptions, 'signal' | 'params' | 'quality'> = {},
) {
  const { path, value } = await readVideoInput(file, { signal, params });
  const definition = parseVideoDefinition(value);
  const { assets = {} } = definition;
  const recipes = await inspectAssetRecipes(
    dirname(path),
    Object.fromEntries(
      Object.entries(assets).flatMap(([id, asset]) =>
        asset.kind === 'graphic' ? [] : ([[id, asset]] as const),
      ),
    ),
    authoredAssetClipIds(definition),
    signal,
    quality,
  );
  return { path, recipes };
}

export async function readVideoInput(
  file: string,
  options: InputOptions,
  record = options.inputs?.record,
  trace?: (edge: ScriptImport) => void,
) {
  if (!isVideoDefinitionPath(file))
    failDefinition('Expected a .shot.ts or .sequence.ts project target.');
  options.signal?.throwIfAborted();
  const resolved = resolve(file);
  record?.(identifyVideoInput(resolved, 'source'));
  const isPackageEntry = basename(resolved) === packageEntryName;
  const physical = await realpath(
    isPackageEntry ? dirname(resolved) : resolved,
  ).catch((cause: unknown) => {
    failDefinition(`Cannot open video definition '${resolved}'.`, { cause });
  });
  const path = isPackageEntry ? join(physical, packageEntryName) : physical;
  if (!isVideoDefinitionPath(path))
    failDefinition('Expected a .shot.ts or .sequence.ts project target.');
  if (path !== resolved) record?.(identifyVideoInput(path, 'source'));
  const params =
    options.params === undefined
      ? undefined
      : validateVideoParameters(options.params);
  if (basename(path) === packageEntryName) {
    if (params !== undefined)
      failDefinition(
        'A packaged build uses its recorded parameters. Package the authored definition again for a different variant.',
      );
    const packaged = await verifyPackageContents(dirname(path), options.signal);
    await checkPackagedBackends(packaged.manifest);
    record?.(identifyVideoInput(packaged.manifestPath, 'source'));
    for (const [path, { identity }] of packaged.fingerprints)
      record?.({ path, kind: 'source', identity });
    return {
      path,
      value: packaged.definition,
      params: undefined,
      verified: packaged.fingerprints,
      packagedGraphics: packaged.graphics,
    };
  }
  const result = await readIsolatedDefinitionScript(
    path,
    options.signal,
    record,
    params,
    options.scriptWorker?.maxOldGenerationSizeMb,
    trace,
  );
  return { path, ...result, verified: undefined, packagedGraphics: undefined };
}
