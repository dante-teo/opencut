import { concurrentMap } from './concurrent-map.js';
import { validateBeautyBinding } from './beauty-analysis.js';
import { runBeautyRecipe } from './beauty-render.js';
import type { BeautyRenderReport } from './beauty-report.js';
import { isActiveBeautyStep } from './beauty-schema.js';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  accountRenderBytes,
  MediaError,
  SourceChangedError,
  enhancementBackendVersion,
  swiftVRVersion,
  hostRenderResources,
  interpolationBackendVersion,
  interpolationSampleBytes,
  interpolationSamplePath,
  probeRecipeMedia,
  recipeBackendVersion,
  runEnhancement,
  runInterpolation,
  runRecipeProcess,
  renderFileLimit,
  sampleMemoryPressure,
} from '@opencut/media';
import type { InterpolationPlan, RecipeProcessLimits } from '@opencut/media';
import { fingerprintFile, hashJson, missing } from './video-integrity.js';
import { assertSourceIdentity, type IdentifiedMedia } from './video-input.js';
import {
  isEnhancementStep,
  isInterpolationStep,
} from './video-recipe-schema.js';
import type { EnhancementStep, RecipeFormat } from './video-recipe-schema.js';
import {
  findMediaEntry,
  materializeMediaEntry,
  mediaCacheMissReason,
} from './video-media-cache.js';
import type { MediaEntry } from './video-media-cache.js';
import {
  preflightPictureTrim,
  recipeArguments,
  recipeMedia,
  recipeStepError,
  resolveRecipeStep,
  validateRecipeOutput,
} from './video-recipe.js';
import type { RecipeInput, RecipeMedia } from './video-recipe.js';
import type { RecipeStep } from './video-recipe.js';

type RecipeLimitOverrides = {
  [K in keyof RecipeProcessLimits]?: RecipeProcessLimits[K] | undefined;
};

export interface VideoProcessingOptions extends RecipeLimitOverrides {
  cacheDirectory?: string | undefined;
  concurrency?: number | undefined;
  onProgress?: (event: VideoProcessingProgress) => void;
}

export interface VideoProcessingProgress {
  assetId: string;
  step: number;
  key: string;
  format: RecipeFormat;
  status: 'started' | 'processing' | 'completed' | 'cache-hit';
  seconds?: number;
}

export interface RecipeRecovery {
  sources: ReadonlyMap<string, Awaited<ReturnType<typeof fingerprintFile>>>;
  record(
    stage: Pick<VideoProcessingProgress, 'assetId' | 'step' | 'key' | 'format'>,
  ): Promise<void>;
}

export interface RecipeCachePlan {
  steps: RecipePlanStep[];
  pendingSources: Map<string, string>;
  captureRebuildEvidence?: boolean;
  rebuildStages?: import('./video-closeout.js').RebuildStage[];
}

export interface RecipePlanStep {
  /** Captured during planning from the same inputs used to derive the cache key. */
  rebuildEvidence?: import('./video-closeout.js').RebuildEvidence;
  assetId: string;
  step: number;
  format: RecipeFormat;
  key?: string;
  status: 'reuse' | 'rebuild';
  reason:
    | 'verified-cache-entry'
    | 'entry-missing'
    | 'entry-invalid'
    | 'upstream-step-needs-build';
  estimatedBytes?: number;
  observedBytes?: number;
  pictureTrim?: NonNullable<RecipeStep['pictureTrim']>;
}

function enhancementDependencies(backend: EnhancementStep['backend']) {
  return backend === 'swiftvr'
    ? ['SwiftVR', 'MLX-Gen 0.41.1', 'Apple Silicon']
    : ['VideoToolbox', 'enhancement-worker'];
}

const MiB = 1024 * 1024;
type ProcessingLimits = RecipeProcessLimits & {
  highQualityNativeBytes: number;
  offlineInterpolationNativeBytes: number;
  highResolutionBeautyNativeBytes: number;
};

function recipeAdmission(budget: number, signal: AbortSignal) {
  let reserved = 0;
  let sampledAt = -Infinity;
  let pressure: ReturnType<typeof sampleMemoryPressure>;
  return async (bytes: number) => {
    for (;;) {
      signal.throwIfAborted();
      if (performance.now() - sampledAt > 250) {
        sampledAt = performance.now();
        pressure = sampleMemoryPressure(signal);
      }
      const level = await pressure;
      if (level === 'critical')
        throw new MediaError(
          'System memory pressure is critical. Free memory and retry the recipe.',
        );
      if (reserved + bytes <= budget && (level !== 'warning' || reserved === 0))
        break;
      await delay(100, undefined, { signal });
    }
    reserved += bytes;
    return () => {
      reserved -= bytes;
    };
  };
}

export async function processVideoRecipes(
  recipes: readonly RecipeInput[],
  options: VideoProcessingOptions = {},
  signal?: AbortSignal,
  recovery?: RecipeRecovery,
  plan?: RecipeCachePlan,
  delivery = false,
) {
  const results = new Map<string, IdentifiedMedia>();
  signal?.throwIfAborted();
  const pending = recipes.filter(({ input, inspection }) => {
    if (
      inspection.steps.every(
        ({ parameters }) =>
          parameters.type === 'beauty' && !isActiveBeautyStep(parameters),
      )
    ) {
      results.set(inspection.assetId, input);
      return false;
    }
    return true;
  });
  if (!pending.length) return results;

  const controller = new AbortController();
  const processingSignal = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  const { concurrency, limits, directory, nativeBudget } =
    processingSettings(options);
  const admit = recipeAdmission(nativeBudget, processingSignal);
  const ffmpeg = await recipeBackendVersion(processingSignal);
  const interpolationVersions: Partial<
    Record<
      InterpolationPlan['backend'],
      ReturnType<typeof interpolationBackendVersion>
    >
  > = {};
  let enhancementVersion:
    ReturnType<typeof enhancementBackendVersion> | undefined;
  let swiftVersion: ReturnType<typeof swiftVRVersion> | undefined;
  const backends = {
    ffmpeg,
    enhancement: (backend: EnhancementStep['backend']) =>
      backend === 'swiftvr'
        ? (swiftVersion ??= swiftVRVersion(processingSignal))
        : (enhancementVersion ??= enhancementBackendVersion(processingSignal)),
    interpolation: (backend: InterpolationPlan['backend']) =>
      (interpolationVersions[backend] ??= interpolationBackendVersion(
        backend,
        processingSignal,
      )),
  };
  if (!plan) await mkdir(directory, { recursive: true, mode: 0o700 });
  const cacheDirectory = await realpath(directory).catch((error: unknown) => {
    if (plan && missing(error)) return directory;
    throw error;
  });
  const fingerprints = new Map<
    string,
    Promise<Awaited<ReturnType<typeof fingerprintFile>>>
  >();
  async function sourceDigest(input: IdentifiedMedia) {
    assertCurrent(input);
    const saved = recovery?.sources.get(input.metadata.path);
    let pending = fingerprints.get(input.identity);
    if (!pending) {
      pending =
        saved?.identity === input.identity
          ? Promise.resolve(saved)
          : fingerprintFile(input.metadata.path, processingSignal);
      fingerprints.set(input.identity, pending);
    }
    const digest = await pending;
    assertCurrent(input);
    if (digest.identity !== input.identity)
      throw new SourceChangedError(
        input.metadata.path,
        'recipe fingerprinting',
        input.identity,
        digest.identity,
      );
    return digest.sha256;
  }
  await concurrentMap(pending, concurrency, async (recipe) => {
    processingSignal.throwIfAborted();
    try {
      const result = await processRecipe(
        recipe,
        cacheDirectory,
        backends,
        limits,
        admit,
        processingSignal,
        sourceDigest,
        options.onProgress,
        recovery,
        plan,
        delivery,
      );
      if (result) results.set(recipe.inspection.assetId, result);
    } catch (error) {
      controller.abort(error);
      throw processingSignal.reason;
    }
  });
  processingSignal.throwIfAborted();
  return results;
}

async function processRecipe(
  { input, inspection, clipIds, sourceTrim }: RecipeInput,
  directory: string,
  backends: {
    ffmpeg: string;
    enhancement: (
      backend: EnhancementStep['backend'],
    ) => ReturnType<typeof enhancementBackendVersion>;
    interpolation: (
      backend: InterpolationPlan['backend'],
    ) => ReturnType<typeof interpolationBackendVersion>;
  },
  limits: ProcessingLimits,
  admit: ReturnType<typeof recipeAdmission>,
  signal: AbortSignal,
  sourceDigest: (input: IdentifiedMedia) => Promise<string>,
  onProgress?: VideoProcessingOptions['onProgress'],
  recovery?: RecipeRecovery,
  plan?: RecipeCachePlan,
  delivery = false,
) {
  const { assetId, steps } = inspection;
  // Collect every active declaration before a cache miss can end traversal.
  if (plan?.rebuildStages) {
    for (const [step, { parameters, format }] of steps.entries()) {
      if (parameters.type === 'beauty' && !isActiveBeautyStep(parameters))
        continue;
      plan.rebuildStages.push({
        assetId,
        step,
        format,
        parameters,
        ffmpeg: backends.ffmpeg,
        externalDependencies:
          parameters.type === 'beauty'
            ? ['beauty-analysis', 'beauty-worker']
            : isEnhancementStep(parameters)
              ? enhancementDependencies(parameters.backend)
              : isInterpolationStep(parameters)
                ? ['VideoToolbox', 'Apple Silicon']
                : [],
      });
    }
  }
  let current = input;
  // A partial final packet affects ffprobe's average, but not the cadence of
  // an interpolation result or subsequent steps that preserve its frame rate.
  let declaredCadence: number | null = null;
  let dependency = await sourceDigest(input);
  for (const [index, { parameters }] of steps.entries()) {
    if (parameters.type === 'beauty' && !isActiveBeautyStep(parameters))
      continue;
    try {
      signal.throwIfAborted();
      assertCurrent(current);
      // Old derived-media manifests predate the color and timing fields
      // needed by VideoToolbox. Refresh those inputs before planning the step.
      const enhancement = isEnhancementStep(parameters) ? parameters : null;
      const swift = enhancement?.backend === 'swiftvr';
      const protectDetail = delivery && parameters.type === 'superResolution';
      const source =
        (enhancement && current.metadata.video?.hasHdrMetadata === undefined) ||
        (isInterpolationStep(parameters) &&
          current.metadata.video?.colorRange === undefined)
          ? await probeRecipeMedia(current.metadata.path, signal)
          : current.metadata;
      const inputMedia = recipeMedia(source);
      inputMedia.frameRate = declaredCadence ?? inputMedia.frameRate;
      const step = resolveRecipeStep(inputMedia, parameters);
      const trim =
        sourceTrim?.index === index
          ? sourceTrim.window
          : await preflightPictureTrim(
              source,
              step,
              {
                assetId,
                clipIds,
                source: source.path,
                index,
              },
              signal,
            ).finally(() => assertCurrent(current));
      if (trim) steps[index]!.pictureTrim = trim.check;
      const analysis =
        parameters.type === 'beauty'
          ? await validateBeautyBinding(
              parameters,
              assetId,
              dependency,
              directory,
              signal,
            )
          : undefined;
      const maxNativeBytes =
        enhancement?.type === 'superResolution' &&
        (swift || enhancement.quality !== 'fast')
          ? limits.highQualityNativeBytes
          : step.interpolation?.backend === 'offline'
            ? limits.offlineInterpolationNativeBytes
            : analysis && pixels(inputMedia) >= 3_000_000
              ? limits.highResolutionBeautyNativeBytes
              : limits.maxNativeBytes;
      const interpolationVersion = step.interpolation
        ? await backends.interpolation(step.interpolation.backend)
        : undefined;
      const enhancementVersions = enhancement
        ? await backends.enhancement(enhancement.backend)
        : [];
      const key = hashJson([
        3,
        backends.ffmpeg,
        dependency,
        inputMedia,
        step.parameters,
        step.format,
        ...(trim ? ['picture-trim-v2'] : []),
        ...(step.interpolation
          ? [step.interpolation, interpolationVersion]
          : []),
        ...enhancementVersions,
        ...(protectDetail ? ['delivery-texture-v1'] : []),
        ...(analysis
          ? [analysis.identity.workerSha256, analysis.sha256, maxNativeBytes]
          : []),
      ]);
      const fields = { assetId, step: index, key, format: step.format };
      const advance = (entry: MediaEntry) => {
        current = entry;
        dependency = `${key}:${entry.sha256}`;
        if (entry.beauty) {
          inspection.beauty = entry.beauty;
          inspection.beautyArtifact = entry.metadata.path;
        }
        if (entry.swiftVRTextureWarnings)
          (inspection.swiftVRTextureWarnings ??= []).push({
            step: index,
            shots: entry.swiftVRTextureWarnings,
          });
        if (entry.superResolutionFallbackShots)
          (inspection.superResolutionFallbacks ??= []).push({
            step: index,
            shots: entry.superResolutionFallbackShots,
          });
        if (entry.interpolationSamples)
          inspection.interpolationSamples = {
            ...entry.interpolationSamples,
            path: interpolationSamplePath(entry.metadata.path),
            step: index,
          };
        if (
          step.interpolation ||
          declaredCadence !== null ||
          (parameters.type === 'trim' && parameters.clock === 'picture')
        )
          declaredCadence = step.media.frameRate;
      };
      const requirements = {
        requiresBeauty: !!analysis,
        requiresTextureAudit:
          protectDetail && (swift ? 'swiftvr' : 'videotoolbox'),
        requiresInterpolationSamples: !!step.interpolation,
      } as const;
      if (plan) {
        if (plan.captureRebuildEvidence) {
          const [first, digest] = dependency.split(':');
          const toolVersions: Record<string, string> = {
            ffmpeg: backends.ffmpeg,
          };
          if (step.interpolation)
            toolVersions[step.interpolation.backend] =
              typeof interpolationVersion === 'string'
                ? interpolationVersion
                : (JSON.stringify(interpolationVersion) ?? '');
          if (enhancement)
            toolVersions.enhancement = JSON.stringify(enhancementVersions);
          Object.assign(fields, {
            rebuildEvidence: {
              input: current.metadata.path,
              inputSha256: digest ?? first!,
              ...(digest && { upstreamKey: first }),
              recipe: {
                parameters: step.parameters,
                inputMedia,
                format: step.format,
                interpolation: step.interpolation,
                pictureTrim: trim?.check,
                protectDetail,
                limits: {
                  maxPixels: limits.maxPixels,
                  maxTemporaryBytes: limits.maxTemporaryBytes,
                  maxNativeBytes,
                  maxBufferedFrames: limits.maxBufferedFrames,
                  timeoutMs: limits.timeoutMs,
                },
              },
              toolVersions,
              // A worker fingerprint alone cannot establish availability of
              // VideoToolbox capabilities or the bound beauty analysis.
              externalDependencies: analysis
                ? ['beauty-analysis', 'beauty-worker']
                : enhancement
                  ? enhancementDependencies(enhancement.backend)
                  : step.interpolation
                    ? [
                        'VideoToolbox',
                        'Apple Silicon',
                        step.interpolation.backend,
                      ]
                    : [],
            },
          });
        }
        const cached = await findMediaEntry(
          directory,
          key,
          step.format,
          signal,
          requirements,
        );
        if (!cached) {
          plan.steps.push({
            ...fields,
            ...(trim && { pictureTrim: trim.check }),
            status: 'rebuild',
            reason: await mediaCacheMissReason(directory, key),
            estimatedBytes: estimateRecipeBytes(step.media),
          });
          for (const [offset, downstream] of steps.slice(index + 1).entries())
            plan.steps.push({
              assetId,
              step: index + offset + 1,
              format: downstream.format,
              status: 'rebuild',
              reason: 'upstream-step-needs-build',
              estimatedBytes: estimateRecipeBytes(downstream.media),
            });
          return;
        }
        plan.steps.push({
          ...fields,
          ...(trim && { pictureTrim: trim.check }),
          status: 'reuse',
          reason: 'verified-cache-entry',
          observedBytes: (await lstat(cached.entry.metadata.path)).size,
        });
        const published = join(directory, key, `media.${step.format}`);
        if (cached.entry.metadata.path !== published)
          plan.pendingSources.set(cached.entry.metadata.path, assetId);
        advance(cached.entry);
        continue;
      }
      const report = (
        status: VideoProcessingProgress['status'],
        seconds?: number,
      ) => {
        onProgress?.({
          ...fields,
          status,
          ...(seconds !== undefined && { seconds }),
        });
      };
      await recovery?.record(fields);
      const { entry, reused } = await materializeMediaEntry(
        directory,
        key,
        step.format,
        signal,
        async (output) => {
          assertCurrent(current);
          if (
            step.media.kind !== 'audio' &&
            [inputMedia, step.media].some(
              (media) => pixels(media) > limits.maxPixels,
            )
          )
            throw new MediaError(
              'Recipe step exceeds its decoded pixel limit.',
            );
          let beauty: BeautyRenderReport | undefined;
          let flaggedShots = 0;
          const release = await admit(maxNativeBytes);
          try {
            report('started');
            const progress = (seconds: number) => report('processing', seconds);
            const stageLimits = {
              ...limits,
              maxNativeBytes,
              maxTemporaryBytes: Math.min(
                limits.maxTemporaryBytes,
                renderFileLimit() ?? Infinity,
              ),
            };
            const execution = [stageLimits, signal, progress] as const;
            if (step.interpolation)
              await runInterpolation(
                source,
                step.interpolation,
                output,
                ...execution,
              );
            else if (enhancement)
              flaggedShots = await runEnhancement(
                source,
                enhancement,
                output,
                ...execution,
                protectDetail,
              );
            else if (analysis && parameters.type === 'beauty')
              beauty = await runBeautyRecipe(
                source,
                parameters,
                analysis,
                output,
                ...execution,
              );
            else
              await runRecipeProcess(
                recipeArguments(source, step, output, trim),
                ...execution,
              );
          } finally {
            release();
          }
          const info = await lstat(output);
          if (
            !info.isFile() ||
            !info.size ||
            info.size > limits.maxTemporaryBytes
          )
            throw new MediaError(
              'Recipe output is empty or exceeds its temporary file limit.',
            );
          const metadata = await probeRecipeMedia(output, signal);
          validateRecipeOutput(source, metadata, step);
          let interpolationSamples:
            Awaited<ReturnType<typeof fingerprintFile>> | undefined;
          if (step.interpolation) {
            const samples = await fingerprintFile(
              interpolationSamplePath(output),
              signal,
            );
            if (
              samples.bytes !==
                step.interpolation.timing.frameCount *
                  interpolationSampleBytes ||
              samples.bytes > limits.maxTemporaryBytes - info.size
            )
              throw new MediaError(
                'Interpolation sample report has an invalid length or exceeds the temporary file limit.',
              );
            interpolationSamples = samples;
          }
          accountRenderBytes(info.size + (interpolationSamples?.bytes ?? 0));
          assertCurrent(current);
          return {
            metadata,
            ...(beauty && { beauty }),
            ...(protectDetail &&
              (swift
                ? { swiftVRTextureWarnings: flaggedShots }
                : { superResolutionFallbackShots: flaggedShots })),
            ...(interpolationSamples && { interpolationSamples }),
          };
        },
        requirements,
      );
      assertCurrent(current);
      report(reused ? 'cache-hit' : 'completed');
      advance(entry);
    } catch (cause) {
      signal.throwIfAborted();
      throw recipeStepError(assetId, index, cause);
    }
  }
  assertCurrent(input);
  return current;
}

function estimateRecipeBytes(media: RecipeMedia) {
  const frames = Math.max(
    1,
    Math.ceil((media.durationSeconds ?? 0) * (media.frameRate ?? 1)),
  );
  return Math.ceil(
    frames * (media.width ?? 0) * (media.height ?? 0) * 1.5 +
      (media.hasAudio
        ? (media.audioDurationSeconds ?? media.durationSeconds ?? 0) * 192000
        : 0),
  );
}

function pixels({ width, height }: RecipeMedia) {
  return (width ?? 0) * (height ?? 0);
}

export function videoRecipeCacheDirectory(cacheDirectory?: string) {
  return resolve(
    cacheDirectory ??
      join(
        process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
        'opencut',
        'recipes-v3',
      ),
  );
}

export function processingSettings(options: VideoProcessingOptions) {
  const host = hostRenderResources();
  const concurrency = Math.min(
    positive('concurrency', options.concurrency ?? 1, 16),
    host.recipeWorkers,
  );
  const nativeBudget = Math.min(
    positive(
      'maxNativeBytes',
      options.maxNativeBytes ?? host.nativeBudgetBytes,
    ),
    host.nativeBudgetBytes,
  );
  const directory = videoRecipeCacheDirectory(options.cacheDirectory);
  const temporaryBytes = positive(
    'maxTemporaryBytes',
    options.maxTemporaryBytes ?? 4 * 1024 * MiB,
  );
  const perWorkerBytes = Math.floor(temporaryBytes / concurrency);
  if (perWorkerBytes < 1024)
    throw new MediaError(
      'Recipe temporary budget must allow at least 1024 bytes per worker.',
    );
  const limits: ProcessingLimits = {
    highQualityNativeBytes: Math.min(nativeBudget, 4096 * MiB),
    offlineInterpolationNativeBytes: Math.min(nativeBudget, 2048 * MiB),
    highResolutionBeautyNativeBytes: Math.min(
      nativeBudget,
      (options.maxNativeBytes === undefined ? 2048 : 4096) * MiB,
    ),
    maxTemporaryBytes: perWorkerBytes,
    maxNativeBytes: Math.min(nativeBudget, 1024 * MiB),
    maxBufferedFrames: positive(
      'maxBufferedFrames',
      options.maxBufferedFrames ?? 32,
      256,
    ),
    maxPixels: positive(
      'maxPixels',
      options.maxPixels ?? 4096 * 2160,
      16384 * 16384,
    ),
    timeoutMs: positive(
      'timeoutMs',
      options.timeoutMs ?? 30 * 60_000,
      2_147_483_647,
    ),
  };
  return { directory, concurrency, limits, nativeBudget };
}

function positive(name: string, value: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max)
    throw new MediaError(
      `Recipe ${name} must be an integer between 1 and ${max}.`,
    );
  return value;
}

function assertCurrent({ metadata: { path }, identity }: IdentifiedMedia) {
  assertSourceIdentity(path, identity, 'recipe processing');
}
