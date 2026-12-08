import { open, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  hostRenderResources,
  isStillImage,
  probeMedia,
  probeRecipeMedia,
  SourceChangedError,
  validateEmbeddedFont,
  videoSourceDuration,
} from '@opencut/media';
import type { MediaMetadata, RenderQuality } from '@opencut/media';
import type { MediaAsset } from './project.js';
import { VideoDefinitionError } from './video-definition.js';
import type { VideoAssetDefinition } from './video-definition.js';
import { identifyVideoInput, videoInputIdentity } from './video-input.js';
import type { IdentifiedMedia, RecordVideoInput } from './video-input.js';
import {
  inspectRecipe,
  preflightPictureTrim,
  recipeStepError,
} from './video-recipe.js';
import { isActiveBeautyStep } from './beauty-schema.js';
import { inheritsRenderQuality } from './video-recipe-schema.js';
import type {
  RecipeMedia,
  RecipeInput,
  VideoRecipeInspection,
} from './video-recipe.js';
import { processVideoRecipes } from './video-processing.js';
import type {
  RecipeRecovery,
  RecipeCachePlan,
  VideoProcessingOptions,
} from './video-processing.js';

const maxStoredProbes = 256;
export type VideoSourceProbes = Map<
  string,
  {
    identity: string;
    standard?: Promise<MediaMetadata>;
    recipe?: Promise<MediaMetadata>;
  }
>;

export interface VideoAssetOptions {
  quality?: RenderQuality | undefined;
  delivery?: boolean | undefined;
  signal?: AbortSignal | undefined;
  probes?: VideoSourceProbes;
  processing?: VideoProcessingOptions | undefined;
  recovery?: RecipeRecovery;
  recipePlan?: RecipeCachePlan;
  pinnedSources?: ReadonlyMap<string, string> | undefined;
  inputs?: {
    record: RecordVideoInput;
    snapshotMedia(path: string, kind?: 'media' | 'font'): Promise<string>;
  };
}

export interface CompiledVideoAsset {
  asset: MediaAsset;
  media?: IdentifiedMedia;
  original?: IdentifiedMedia;
}

type PreparedAsset =
  | { id: string; compiled: CompiledVideoAsset }
  | {
      id: string;
      definition: VideoAssetDefinition;
      path: string;
      recipe: RecipeInput;
    };

export async function compileVideoAssets(
  directory: string,
  definitions: Readonly<Record<string, VideoAssetDefinition>>,
  referenced: ReadonlySet<string>,
  clipIds: ReadonlyMap<string, readonly string[]>,
  {
    signal,
    probes = new Map(),
    inputs,
    processing,
    recovery,
    recipePlan,
    pinnedSources,
    quality = 'quality',
    delivery = false,
  }: VideoAssetOptions,
) {
  const ids = Object.keys(definitions).sort();
  const prepared = new Array<PreparedAsset>(ids.length);
  let next = 0;
  const failures: { index: number; error: unknown }[] = [];
  const prepare = async (id: string): Promise<PreparedAsset> => {
    signal?.throwIfAborted();
    const definition = definitions[id]!;
    const path = resolve(directory, definition.path);
    const pinned = pinnedSources?.get(path);
    inputs?.record(identifyVideoInput(path, 'media'));
    if (definition.recipe) {
      const source = pinned ?? path;
      const recipe = await readAssetRecipe(id, definition, source, {
        signal,
        record: inputs?.record,
        probes,
        quality,
      });
      if (pinned) recipe.inspection.source = path;
      recipe.clipIds = clipIds.get(id) ?? [];
      if (referenced.has(id)) await checkSourcePictureTrim(recipe, signal);
      return { id, definition, path: source, recipe };
    }
    const source = pinned ?? (inputs ? await inputs.snapshotMedia(path) : path);
    const media = await probeAsset(id, source, { signal, probes });
    return { id, compiled: compileProbedAsset(id, definition, media) };
  };

  const worker = async () => {
    while (!failures.length && next < ids.length) {
      const index = next++;
      try {
        prepared[index] = await prepare(ids[index]!);
      } catch (error) {
        failures.push({ index, error });
      }
    }
  };
  const available = ids.length > 1 ? hostRenderResources().recipeWorkers : 1;
  const requested = processing?.concurrency;
  const limit =
    requested !== undefined && Number.isSafeInteger(requested) && requested > 0
      ? Math.min(requested, available)
      : available;
  // Drain admitted source probes before returning a failure. Keep the first
  // error in asset order even when a later probe finishes earlier.
  await Promise.all(
    Array.from({ length: Math.min(ids.length, limit) }, worker),
  );
  const [failure] = failures.sort((a, b) => a.index - b.index);
  if (failure) throw failure.error;
  const required = prepared.flatMap((asset) =>
    'recipe' in asset && referenced.has(asset.id) ? [asset.recipe] : [],
  );
  const processed = await processVideoRecipes(
    required,
    processing,
    signal,
    recovery,
    recipePlan,
    delivery,
  );
  const assets = new Map<string, CompiledVideoAsset>();
  const recipes: VideoRecipeInspection[] = [];
  for (const asset of prepared) {
    if ('compiled' in asset) {
      assets.set(asset.id, asset.compiled);
      continue;
    }
    const { id, definition, path, recipe } = asset;
    recipes.push(recipe.inspection);
    const observed = videoInputIdentity(path);
    if (observed !== recipe.input.identity)
      throw new SourceChangedError(
        path,
        'recipe compilation',
        recipe.input.identity,
        observed,
      );
    const media =
      processed.get(id) ??
      (recipePlan && referenced.has(id)
        ? predictRecipeOutput(recipe, recipePlan)
        : undefined);
    if (media) {
      const pinned = inputs
        ? await pinDerivedAsset(id, media, inputs.snapshotMedia)
        : media;
      assets.set(id, {
        ...compileProbedAsset(id, definition, pinned),
        original: recipe.input,
      });
    } else {
      assets.set(id, {
        original: recipe.input,
        asset: describeUnusedRecipe(
          id,
          definition,
          recipe.inspection.steps.at(-1)!.media,
        ),
      });
    }
  }
  const qualitySensitive = required.some(({ inspection: { assetId } }) =>
    definitions[assetId]?.recipe?.some(inheritsRenderQuality),
  );
  const deliverySensitive = required.some(({ inspection }) =>
    inspection.steps.some(
      ({ parameters }) => parameters.type === 'superResolution',
    ),
  );
  return { assets, recipes, qualitySensitive, deliverySensitive };
}

/** Estimated streams for planning only. The renderer always requires probed artifacts. */
function predictRecipeOutput(
  { input, inspection }: RecipeInput,
  plan: RecipeCachePlan,
) {
  const { assetId } = inspection;
  const { media, format } = inspection.steps.at(-1)!;
  const path = `opencut-pending:${assetId}`;
  plan.pendingSources.set(path, assetId);
  const { metadata } = input;
  const video =
    media.kind !== 'audio' && metadata.video
      ? {
          ...metadata.video,
          width: media.width,
          height: media.height,
          rotation: 0,
          sampleAspectRatio: 1,
          frameRate: media.frameRate,
          durationSeconds: media.durationSeconds,
          startTimeSeconds: media.videoStartSeconds,
        }
      : null;
  const audio =
    media.hasAudio && metadata.audio
      ? {
          ...metadata.audio,
          durationSeconds: media.audioDurationSeconds,
          startTimeSeconds: media.audioStartSeconds,
        }
      : null;
  return {
    identity: path,
    metadata: {
      path,
      formatName: format === 'png' ? 'png_pipe' : format,
      startTimeSeconds: 0,
      durationSeconds: media.durationSeconds,
      hasAudio: !!audio,
      video,
      audio,
      streams: [...(video ? [video] : []), ...(audio ? [audio] : [])],
    },
  };
}

export async function inspectAssetRecipes(
  directory: string,
  definitions: Readonly<Record<string, VideoAssetDefinition>>,
  clipIds: ReadonlyMap<string, readonly string[]>,
  signal?: AbortSignal,
  quality: RenderQuality = 'quality',
) {
  const recipes: VideoRecipeInspection[] = [];
  for (const id of Object.keys(definitions).sort()) {
    const definition = definitions[id]!;
    if (!definition.recipe) continue;
    const recipe = await readAssetRecipe(
      id,
      definition,
      resolve(directory, definition.path),
      { signal, quality },
    );
    recipe.clipIds = clipIds.get(id) ?? [];
    await checkSourcePictureTrim(recipe, signal);
    recipes.push(recipe.inspection);
  }
  signal?.throwIfAborted();
  return recipes;
}

async function checkSourcePictureTrim(
  recipe: RecipeInput,
  signal?: AbortSignal,
) {
  const { inspection, input, clipIds } = recipe;
  const { assetId, source, steps } = inspection;
  const index = steps.findIndex(
    ({ parameters }) =>
      parameters.type !== 'beauty' || isActiveBeautyStep(parameters),
  );
  const step = steps[index];
  if (step?.parameters.type !== 'trim' || step.parameters.clock !== 'picture')
    return;
  try {
    const window = await preflightPictureTrim(
      input.metadata,
      step,
      { assetId, clipIds, source, index },
      signal,
    ).finally(() => {
      signal?.throwIfAborted();
      const observed = videoInputIdentity(input.metadata.path);
      if (observed !== input.identity)
        throw new SourceChangedError(
          input.metadata.path,
          'picture trim preflight',
          input.identity,
          observed,
        );
    });
    if (window) {
      step.pictureTrim = window.check;
      recipe.sourceTrim = { index, window };
    }
  } catch (cause) {
    signal?.throwIfAborted();
    throw recipeStepError(assetId, index, cause);
  }
}

async function readAssetRecipe(
  id: string,
  definition: VideoAssetDefinition,
  path: string,
  { quality, ...options }: ProbeOptions & { quality: RenderQuality },
): Promise<RecipeInput> {
  if (definition.freezeFrame)
    throw new VideoDefinitionError(
      `assets.${id}: Choose either recipe or freezeFrame.`,
    );
  const input = await probeAsset(id, path, { ...options, recipe: true });
  return {
    input,
    clipIds: [],
    inspection: inspectRecipe(
      id,
      input.metadata,
      definition.recipe!,
      definition.kind,
      quality,
    ),
  };
}

interface ProbeOptions {
  signal?: AbortSignal | undefined;
  probes?: VideoSourceProbes;
  recipe?: boolean;
  record?: RecordVideoInput | undefined;
}

async function probeAsset(
  id: string,
  path: string,
  { signal, probes, recipe = false, record }: ProbeOptions,
): Promise<IdentifiedMedia> {
  signal?.throwIfAborted();
  const identity = videoInputIdentity(path);
  let metadata: MediaMetadata;
  try {
    const canonical = await realpath(path);
    record?.(identifyVideoInput(canonical, 'media'));
    const probe = recipe ? probeRecipeMedia : probeMedia;
    let entry = probes?.get(canonical);
    if (identity && probes) {
      if (entry?.identity !== identity) entry = { identity };
      probes.delete(canonical);
      probes.set(canonical, entry);
      if (probes.size > maxStoredProbes)
        probes.delete(probes.keys().next().value!);
    }
    const mode = recipe ? 'recipe' : 'standard';
    const pending = entry?.[mode] ?? probe(canonical, signal);
    if (entry) entry[mode] = pending;
    try {
      metadata = await pending;
    } catch (error) {
      if (entry?.[mode] === pending) delete entry[mode];
      throw error;
    }
  } catch (cause) {
    signal?.throwIfAborted();
    const observed = videoInputIdentity(path);
    if (identity && observed !== identity)
      throw new SourceChangedError(path, 'media probe', identity, observed);
    throw new VideoDefinitionError(
      `assets.${id}.path: Cannot probe '${path}': ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  const stage = recipe ? 'recipe inspection' : 'media probe';
  if (!identity) throw new SourceChangedError(path, stage, identity);
  for (const input of new Set([path, metadata.path])) {
    const observed = videoInputIdentity(input);
    if (observed !== identity)
      throw new SourceChangedError(input, stage, identity, observed);
  }
  return { metadata, identity };
}

async function pinDerivedAsset(
  id: string,
  { metadata, identity }: IdentifiedMedia,
  snapshotMedia: (path: string) => Promise<string>,
): Promise<IdentifiedMedia> {
  const path = await snapshotMedia(metadata.path);
  const snapshotIdentity = videoInputIdentity(path);
  const observed = videoInputIdentity(metadata.path);
  if (observed !== identity)
    throw new SourceChangedError(
      metadata.path,
      'recipe snapshot',
      identity,
      observed,
    );
  if (!snapshotIdentity)
    throw new VideoDefinitionError(`assets.${id}: Recipe snapshot is missing.`);
  return { metadata: { ...metadata, path }, identity: snapshotIdentity };
}

function describeUnusedRecipe(
  id: string,
  definition: VideoAssetDefinition,
  media: RecipeMedia,
): MediaAsset {
  const { kind, width, height, durationSeconds, frameRate, hasAudio } = media;
  return {
    ...assetReference(id, definition),
    mediaTypes:
      kind === 'audio' ? ['audio'] : hasAudio ? ['video', 'audio'] : ['video'],
    metadata: {
      kind,
      width,
      height,
      durationSeconds,
      frameRate,
      hasAudio,
      formatName: null,
      videoCodec: null,
      audioCodec: null,
      frameRateRatio: null,
    },
  };
}

function assetReference(
  id: string,
  { path, name = id, provenance }: VideoAssetDefinition,
) {
  return { id, name, provenance, file: { type: 'relative' as const, path } };
}

/** Translate probe metadata into the compiled asset fields. */
export function describeMediaAsset(probed: MediaMetadata) {
  const image = isStillImage(probed);
  const durationSeconds = image ? null : probed.durationSeconds;
  const videoMicroseconds = Math.round(
    (videoSourceDuration(probed) ?? 0) * 1_000_000,
  );
  const mediaTypes: MediaAsset['mediaTypes'] = [];
  if (probed.video) mediaTypes.push('video');
  if (probed.audio) mediaTypes.push('audio');
  const asset: Pick<MediaAsset, 'mediaTypes' | 'duration'> & {
    metadata: NonNullable<MediaAsset['metadata']>;
  } = {
    mediaTypes,
    metadata: {
      kind: image ? 'image' : probed.video ? 'video' : 'audio',
      formatName: probed.formatName,
      durationSeconds,
      ...(!image &&
        Number.isSafeInteger(videoMicroseconds) &&
        videoMicroseconds > 0 && {
          videoDuration: {
            numerator: videoMicroseconds,
            denominator: 1_000_000,
          },
        }),
      width: probed.video?.width ?? null,
      height: probed.video?.height ?? null,
      videoCodec: probed.video?.codec ?? null,
      audioCodec: probed.audio?.codec ?? null,
      frameRate: image ? null : (probed.video?.frameRate ?? null),
      frameRateRatio: image ? null : (probed.video?.frameRateRatio ?? null),
      hasAudio: probed.hasAudio,
    },
  };
  // ffprobe exposes decimal seconds. Record the source bound to microsecond precision.
  if (durationSeconds !== null && durationSeconds > 0) {
    const numerator = Math.round(durationSeconds * 1_000_000);
    if (Number.isSafeInteger(numerator) && numerator > 0)
      asset.duration = { numerator, denominator: 1_000_000 };
  }
  return asset;
}

export async function readEmbeddedFont(path: string) {
  const file = await open(path, 'r');
  let bytes: Buffer;
  try {
    const { size } = await file.stat();
    if (!size || size > 2_097_152)
      throw new Error('Choose a TTF or OTF font up to 2 MiB.');
    bytes = Buffer.alloc(size);
    const { bytesRead } = await file.read(bytes, 0, size, 0);
    if (bytesRead !== size)
      throw new Error('The font file changed while reading.');
  } finally {
    await file.close();
  }
  await validateEmbeddedFont(bytes);
  return bytes.toString('base64');
}

function compileProbedAsset(
  id: string,
  definition: VideoAssetDefinition,
  media: IdentifiedMedia,
): CompiledVideoAsset {
  const source = media.metadata;
  const { path, kind, freezeFrame } = definition;
  const described = describeMediaAsset(source);
  if (freezeFrame) {
    const end = videoSourceDuration(source);
    if (
      kind !== 'image' ||
      described.metadata.kind !== 'video' ||
      !source.video?.frameRate ||
      (end !== null && freezeFrame.numerator / freezeFrame.denominator >= end)
    )
      throw new VideoDefinitionError(
        `assets.${id}.freezeFrame: Choose a source time inside a timed video and set kind to image.`,
      );
  }
  const asset: MediaAsset = {
    ...assetReference(id, definition),
    ...(freezeFrame && { freezeFrame }),
    mediaTypes: freezeFrame ? ['video'] : described.mediaTypes,
    metadata: freezeFrame
      ? {
          ...described.metadata,
          kind: 'image',
          durationSeconds: null,
          videoDuration: undefined,
          frameRate: null,
          frameRateRatio: null,
          hasAudio: false,
          audioCodec: null,
          videoCodec: 'png',
        }
      : described.metadata,
  };
  if (
    asset.metadata?.kind !== kind ||
    asset.mediaTypes.length === 0 ||
    (kind === 'video' && !source.video?.frameRate)
  )
    throw new VideoDefinitionError(
      `assets.${id}: '${path}' does not match the declared ${kind} source and streams.`,
    );
  return { media, asset };
}
