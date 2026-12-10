import { lstat, realpath, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  inspectTimelineRender,
  checkRenderEncoders,
  recipeBackendVersion,
  probeMedia,
  isStillImage,
  orientedSource,
  MediaError,
  outputScratchRoot,
  SourceChangedError,
} from '@opencut/media';
import { evaluateVisual, usesLayerTransform } from '@opencut/shared';
import { compileVideoInput } from './video-files.js';
import { compiledExecutionPlan } from './video-compiler.js';
import { findMediaEntry, mediaCacheMissReason } from './video-media-cache.js';
import { ifPresent, missing } from './video-integrity.js';
import { videoInputIdentity } from './video-input.js';
import { processingSettings } from './video-processing.js';
import type { RecipePlanStep } from './video-processing.js';
import { clipSpeed } from './clip-timing.js';
import { isInterpolationStep } from './video-recipe-schema.js';
import type { VideoRenderOptions } from './video-render.js';
import { bindGraphicAudio } from './graphic-audio.js';
import { protectRenderInputs } from './video-render.js';
import {
  cachePictureFrameIndices,
  planCutSamples,
  sourceWindowReport,
} from './render-source-sampling.js';
import { originalRecipeTime } from './video-recipe.js';
import { buildReceiptsDirectory } from './video-build.js';
import { deliveryReportPath } from './video-render-report.js';
import { checkVideoSourceCoverage } from './video-source-coverage.js';
import { resolvePictureFraming } from './timeline-framing.js';
import { frameTime } from './time.js';
import { inspectVideoAudioReuse } from './video-audio-reuse.js';

async function freeSpace(directory: string) {
  let path = resolve(directory);
  for (;;) {
    try {
      const stats = await statfs(path, { bigint: true });
      return {
        path: directory,
        measuredAt: path,
        freeBytes: Number(stats.bavail * stats.bsize),
      };
    } catch (error) {
      if (!missing(error) || dirname(path) === path) throw error;
      path = dirname(path);
    }
  }
}

function cadenceConversion(input: number, output: number) {
  if (input < output - 0.000001) return 'frame-repetition';
  if (input > output + 0.000001) return 'frame-selection';
}

/** Inspect the current cache snapshot without writing checkpoints or building media. */
export async function planVideoRender(
  file: string,
  output: string,
  {
    processing,
    params,
    audioMixEdit,
    musicSelection,
    audioMixCacheDirectory,
    approvedAudio,
    burnSubtitles = true,
    pictureCacheDirectory,
    sourceSamples,
    skipEncoderProbe,
    scratchBudgetBytes,
    quality = 'quality',
    ...controls
  }: VideoRenderOptions & {
    approvedAudio?: string | undefined;
    sourceSamples?: boolean | undefined;
    skipEncoderProbe?: boolean | undefined;
    scratchBudgetBytes?: number | undefined;
  } = {},
) {
  const signal = controls.signal ?? new AbortController().signal;
  const recipeSteps: RecipePlanStep[] = [];
  const pendingSources = new Map<string, string>();
  const authoredPaths = controls.overwrite ? new Set<string>() : undefined;
  const video = await compileVideoInput(file, {
    params,
    processing,
    audioMixEdit,
    musicSelection,
    quality,
    signal,
    preview: !burnSubtitles,
    delivery: true,
    authoredPaths,
    recipePlan: { steps: recipeSteps, pendingSources },
  });
  const compiled = await compiledExecutionPlan(video);
  const audioReuse =
    approvedAudio === undefined
      ? undefined
      : await inspectVideoAudioReuse(
          video,
          compiled,
          { ...controls, output, signal },
          approvedAudio,
          pendingSources,
        );
  const audioBlocked = audioReuse?.report.status === 'blocked';
  const { plan: bound } = bindGraphicAudio(
    video,
    compiled,
    async () => {
      throw new Error('Planning cannot sample graphic audio.');
    },
    undefined,
    controls,
    signal,
  );
  const plan = burnSubtitles
    ? bound
    : {
        ...bound,
        visualClips: bound.visualClips.filter(({ subtitle }) => !subtitle),
      };
  if (authoredPaths)
    await protectRenderInputs(
      video,
      output,
      [...plan.sourceMetadata.keys(), ...authoredPaths],
      signal,
    );
  const pictureRoot =
    pictureCacheDirectory && resolve(pictureCacheDirectory, 'picture-v1');
  const cache =
    pictureRoot &&
    (await realpath(pictureRoot).catch((error: unknown) => {
      if (missing(error)) return pictureRoot;
      throw error;
    }));
  if (cache && /[\r\n]/.test(cache))
    throw new MediaError('Picture cache paths cannot contain line breaks.');
  const timeline = await inspectTimelineRender(
    {
      ...plan,
      ...controls,
      ...audioReuse?.audioControls,
      output,
      quality,
      signal,
    },
    {
      pendingSources,
      skipEncoderProbe: skipEncoderProbe || audioBlocked,
      ...(cache && {
        cache: {
          backend: await recipeBackendVersion(signal),
          sourceIdentity(path: string) {
            if (pendingSources.has(path)) return path;
            const identity = video.sourceIdentity(path);
            const observed = videoInputIdentity(path);
            if (!identity || identity !== observed)
              throw new SourceChangedError(
                path,
                'picture render planning',
                identity ?? null,
                observed,
              );
            return identity;
          },
        },
      }),
    },
  );
  const frameIndex = cachePictureFrameIndices(signal);
  const sourceCoverage = await checkVideoSourceCoverage(
    video,
    { ...controls, signal },
    { plan, frameIndex },
  );
  let observedPictureBytes = 0;
  let savedPicture:
    | {
        id?: string;
        key?: string;
        status: 'save' | 'reuse' | 'blocked';
        reason?: string;
      }
    | undefined;
  const version = controls.pictureVersion;
  if (cache && version) {
    const { savedKey: key } = timeline;
    if (version === 'save')
      savedPicture = { status: 'save', ...(key && { key }) };
    else if (!key || !version.startsWith(key + '.'))
      savedPicture = {
        id: version,
        status: 'blocked',
        reason: key
          ? 'picture-or-encoder-key-changed'
          : 'recipe-artifact-needed-for-key',
      };
    else {
      const found = await findMediaEntry(cache, version, 'mp4', signal);
      if (found)
        observedPictureBytes += (await lstat(found.entry.metadata.path)).size;
      if (found?.directory === join(cache, version) && controls.overwrite)
        await protectRenderInputs(
          video,
          output,
          [found.entry.metadata.path],
          signal,
        );
      savedPicture =
        found?.directory === join(cache, version)
          ? { id: version, key, status: 'reuse' }
          : {
              id: version,
              key,
              status: 'blocked',
              reason: await mediaCacheMissReason(cache, version),
            };
    }
  }
  const lookups = new Map<
    string,
    { status: 'reuse' | 'rebuild'; reason: string }
  >();
  const pictureRanges = [];
  for (const { key, pending, startFrame, endFrame } of timeline.ranges) {
    signal.throwIfAborted();
    let decision: { status: 'reuse' | 'rebuild'; reason: string };
    if (savedPicture?.status === 'reuse')
      decision = { status: 'reuse', reason: 'verified-saved-picture' };
    else if (pending)
      decision = {
        status: 'rebuild',
        reason: 'recipe-artifact-needed-for-key',
      };
    else if (!cache || !key)
      decision = { status: 'rebuild', reason: 'picture-cache-disabled' };
    else {
      const earlier = lookups.get(key);
      if (earlier)
        decision =
          earlier.status === 'rebuild'
            ? { status: 'reuse', reason: 'scheduled-earlier-range' }
            : earlier;
      else {
        const found = await findMediaEntry(cache, key, 'mkv', signal);
        if (found)
          observedPictureBytes += (await lstat(found.entry.metadata.path)).size;
        decision = found
          ? { status: 'reuse', reason: 'verified-cache-entry' }
          : {
              status: 'rebuild',
              reason: await mediaCacheMissReason(cache, key),
            };
        lookups.set(key, decision);
      }
    }
    pictureRanges.push({
      startFrame,
      endFrame,
      ...decision,
      ...(key && !pending && { key }),
      ...(pending && { recipeAssets: pending }),
      ...(decision.status === 'rebuild' &&
        endFrame - startFrame > timeline.pictureRangeLimit && {
          timeoutRisk: 'large-picture-range',
        }),
    });
  }
  const pictureFramesToBuild = pictureRanges.reduce(
    (total, range) =>
      total +
      (range.status === 'rebuild' ? range.endFrame - range.startFrame : 0),
    0,
  );
  const deliveryBlocked = audioBlocked || savedPicture?.status === 'blocked';
  const checkEncoders = !deliveryBlocked && !skipEncoderProbe;
  if (checkEncoders)
    await checkRenderEncoders(
      [
        ...(savedPicture?.status === 'reuse' ? [] : [timeline.encoder.name]),
        ...(audioReuse ? [] : ['aac']),
        ...((cache ? pictureFramesToBuild > 0 : timeline.requiresFfv1)
          ? ['ffv1']
          : []),
      ],
      signal,
    );
  const recipeRoot = processingSettings(processing ?? {}).directory;
  const outputDirectory = dirname(resolve(output));
  const scratchDirectory = await outputScratchRoot(
    outputDirectory,
    dirname(video.path),
  );
  const requestedDirectories = [
    ...new Set([
      outputDirectory,
      scratchDirectory,
      recipeRoot,
      ...(pictureCacheDirectory ? [resolve(pictureCacheDirectory)] : []),
      ...(audioMixCacheDirectory ? [resolve(audioMixCacheDirectory)] : []),
      ...(video.layoutAssertions?.length ? [tmpdir()] : []),
    ]),
  ];
  const sourcePaths = new Set([
    ...plan.visualClips.flatMap((clip) =>
      clip.path && !clip.graphic
        ? [clip.path]
        : Object.values(clip.graphic?.mediaFrames ?? {}).map(
            ({ path }) => path,
          ),
    ),
    ...plan.audioClips.map(({ path }) => path),
  ]);
  let sourceCopies = 0;
  for (const path of sourcePaths) {
    signal.throwIfAborted();
    if (!pendingSources.has(path)) sourceCopies += (await lstat(path)).size;
  }
  const recipeOutputs = recipeSteps.reduce(
    (sum, step) => sum + (step.estimatedBytes ?? 0),
    0,
  );
  const {
    outputWidth,
    outputHeight,
    durationSeconds,
    outputFrameCount,
    outputFrameRate,
    encoder,
  } = timeline;
  const rateControl = encoder.settings.rateControl;
  const delivery = Math.ceil(
    (rateControl.mode === 'bitrate'
      ? rateControl.bitrateKbps * 125 * durationSeconds
      : (outputWidth * outputHeight * outputFrameCount * 0.1) / 8) +
      (controls.audioBitrateKbps ?? 192) * 125 * durationSeconds,
  );
  const pictureIntermediates =
    cache || pictureRanges.length > 1
      ? outputWidth * outputHeight * 1.5 * pictureFramesToBuild
      : 0;
  const transformedFrames = [
    ...plan.visualClips,
    ...(plan.visualTransitions?.flatMap(({ layers }) => layers) ?? []),
  ].reduce(
    (sum, clip) =>
      sum +
      (clip.graphic ||
      clip.grade ||
      clip.crop ||
      'ramp' in clip ||
      usesLayerTransform(clip.rotation, !!clip.animation)
        ? clip.frameCount
        : 0),
    0,
  );
  const transformIntermediates =
    pictureFramesToBuild && plan.width * plan.height * 4 * transformedFrames;
  const audioIntermediates =
    !audioReuse &&
    plan.professionalMix?.enabled !== false &&
    (plan.professionalMix || plan.musicComparison?.matchLoudness)
      ? Math.ceil(
          durationSeconds *
            (controls.audioSampleRate ?? 48000) *
            (controls.audioChannels ?? 2) *
            4 *
            (plan.audioClips.length + 2),
        )
      : 0;
  const approvedAudioSnapshot = audioReuse?.approvedBytes ?? 0;
  const components = {
    sourceCopies,
    ...(audioReuse && { approvedAudioSnapshot }),
    recipeOutputs,
    pictureIntermediates,
    transformIntermediates,
    audioIntermediates,
    graphicsCache:
      cache &&
      pictureFramesToBuild &&
      [
        ...plan.visualClips,
        ...(plan.visualTransitions?.flatMap(({ layers }) => layers) ?? []),
      ].some(({ graphic }) => graphic)
        ? Math.min(256 * 1024 ** 2, transformIntermediates)
        : 0,
    stagedDelivery: delivery * (savedPicture?.status === 'save' ? 2 : 1),
  };
  const peakScratchBytes = Object.values(components).reduce(
    (sum, bytes) => sum + bytes,
    0,
  );
  const temporary = {
    success: 'removed',
    failure: 'removed',
    cancellation: 'removed',
  };
  const persistent = {
    success: 'retained',
    failure: 'completed-entries-retained',
    cancellation: 'completed-entries-retained',
  };
  const stages = [
    {
      stage: 'source-snapshots',
      directory: scratchDirectory,
      estimatedBytes: sourceCopies,
      lifecycle: temporary,
      reclaim: 'automatic',
    },
    ...(approvedAudioSnapshot
      ? [
          {
            stage: 'approved-audio-snapshot',
            directory: scratchDirectory,
            estimatedBytes: approvedAudioSnapshot,
            lifecycle: temporary,
            reclaim: 'automatic',
          },
        ]
      : []),
    {
      stage: 'recipe-outputs',
      directory: recipeRoot,
      estimatedBytes: recipeOutputs,
      lifecycle: persistent,
      reclaim: 'reviewed-recipe-cleanup',
    },
    {
      stage: 'build-receipts',
      directory: buildReceiptsDirectory(recipeRoot),
      estimatedBytes: null,
      lifecycle: persistent,
      reclaim: 'protected',
    },
    {
      stage: 'layer-and-audio-intermediates',
      directory: scratchDirectory,
      estimatedBytes: transformIntermediates + audioIntermediates,
      lifecycle: temporary,
      reclaim: 'automatic',
    },
    {
      stage: 'picture-ranges',
      directory: cache || scratchDirectory,
      estimatedBytes: pictureIntermediates,
      lifecycle: cache ? persistent : temporary,
      reclaim: cache ? 'manual-review' : 'automatic',
    },
    ...(cache
      ? [
          {
            stage: 'graphic-frame-cache',
            directory: resolve(pictureCacheDirectory!, 'graphics-v1'),
            estimatedBytes: components.graphicsCache,
            lifecycle: persistent,
            reclaim: 'manual-review',
          },
        ]
      : []),
    ...(savedPicture?.status === 'save'
      ? [
          {
            stage: 'saved-picture',
            directory: cache,
            estimatedBytes: delivery,
            lifecycle: persistent,
            reclaim: 'manual-review',
          },
        ]
      : []),
    ...(audioMixCacheDirectory && audioIntermediates
      ? [
          {
            stage: 'audio-mix-cache',
            directory: resolve(audioMixCacheDirectory, 'audio-mix-v1'),
            estimatedBytes: null,
            lifecycle: persistent,
            reclaim: 'manual-review',
          },
        ]
      : []),
    ...(video.layoutAssertions?.length
      ? [
          {
            stage: 'layout-checks',
            directory: tmpdir(),
            estimatedBytes: null,
            lifecycle: temporary,
            reclaim: 'automatic',
          },
        ]
      : []),
    {
      stage: 'delivery-staging',
      directory: scratchDirectory,
      estimatedBytes: delivery,
      lifecycle: temporary,
      reclaim: 'automatic',
    },
    {
      stage: 'delivery',
      paths: [resolve(output), deliveryReportPath(output)],
      estimatedBytes: delivery,
      lifecycle: {
        success: 'published',
        failure: 'previous-delivery-preserved',
        cancellation: 'previous-delivery-preserved',
      },
      reclaim: 'protected',
    },
  ].map((stage) => ({
    ...stage,
    writes: !deliveryBlocked && stage.estimatedBytes !== 0,
  }));
  const [existingDelivery, existingReport] = await Promise.all(
    [resolve(output), deliveryReportPath(output)].map((path) =>
      ifPresent(lstat(path)),
    ),
  );
  const composition = {
    width: plan.width,
    height: plan.height,
    frameRate: plan.frameRate,
    frameCount: plan.frameCount,
    durationSeconds:
      (plan.frameCount * plan.frameRate.denominator) / plan.frameRate.numerator,
  };
  const deliveryFormat = {
    width: outputWidth,
    height: outputHeight,
    frameRate: outputFrameRate,
    frameCount: outputFrameCount,
    durationSeconds,
  };
  const clips = new Map(video.project.clips.map((clip) => [clip.id, clip]));
  const recipes = new Map(
    video.recipes.map((recipe) => [recipe.assetId, recipe]),
  );
  const compositionFps =
    composition.frameRate.numerator / composition.frameRate.denominator;
  const deliveryFps = outputFrameRate.numerator / outputFrameRate.denominator;
  const deliveryMethod =
    cadenceConversion(compositionFps, deliveryFps) ?? 'same-grid';
  const cutSamples =
    sourceSamples &&
    planCutSamples(
      video,
      composition.frameRate,
      outputFrameRate,
      signal,
      frameIndex,
    );
  const originalMetadata = new Map<
    string,
    Awaited<ReturnType<typeof probeMedia>>
  >();
  const shots = [];
  const stills = [];
  for (const layer of plan.visualClips) {
    if (!layer.path || layer.graphic || layer.freezeFrame) continue;
    const clip = clips.get(layer.clipId);
    const media = plan.sourceMetadata.get(layer.path);
    if (media?.video && isStillImage(media) && clip?.assetId) {
      const oriented = orientedSource(media.video);
      const frames = [layer.timelineStartFrame];
      if (layer.animation && layer.frameCount > 1)
        frames.push(layer.timelineStartFrame + layer.frameCount - 1);
      const framing = frames.map((frame) => {
        const { geometry, ...details } = resolvePictureFraming(
          plan.width,
          plan.height,
          oriented,
          layer.clipId,
          evaluateVisual(
            layer,
            layer.animation?.keyframes,
            frameTime(frame, plan.frameRate),
            layer.animation?.start,
          ),
          !!layer.animation,
        );
        const x = geometry.scaledWidth / details.sourceWindow.width;
        const y = geometry.scaledHeight / details.sourceWindow.height;
        return {
          frame,
          ...details,
          scaledSize: {
            width: geometry.scaledWidth,
            height: geometry.scaledHeight,
          },
          compositionScale: { x, y },
          deliveryScale: {
            x: x * (outputWidth / plan.width),
            y: y * (outputHeight / plan.height),
          },
        };
      });
      stills.push({
        clipId: layer.clipId,
        assetId: clip.assetId,
        path: layer.path,
        startFrame: layer.timelineStartFrame,
        frameCount: layer.frameCount,
        startSeconds: layer.timelineStartFrame / compositionFps,
        sourceSize: oriented,
        color: timeline.color.sources.find(({ path }) => path === layer.path),
        outputColor: timeline.color.delivery,
        framing,
      });
      continue;
    }
    if (
      !clip?.assetId ||
      video.definition.assets?.[clip.assetId]?.kind !== 'video'
    )
      continue;
    const recipe = recipes.get(clip.assetId);
    const steps = recipe?.steps;
    const cadenceIndex =
      steps?.findLastIndex(
        ({ parameters }) =>
          isInterpolationStep(parameters) || parameters.type === 'frameRate',
      ) ?? -1;
    const recipeCadence = steps?.[cadenceIndex];
    const mediaFps =
      recipeCadence?.media.frameRate ??
      plan.sourceMetadata.get(layer.path)?.video?.frameRate ??
      null;
    const speed = clipSpeed(clip);
    const playbackFps =
      mediaFps === null
        ? null
        : (mediaFps * speed.numerator) / speed.denominator;
    const parameters = recipeCadence?.parameters;
    const interpolation =
      parameters && isInterpolationStep(parameters)
        ? parameters.type
        : undefined;
    const beforeRecipeFps =
      steps?.[cadenceIndex - 1]?.media.frameRate ?? recipe?.sourceFrameRate;
    const recipeMethod = interpolation
      ? 'interpolation'
      : parameters?.type === 'frameRate' &&
          beforeRecipeFps != null &&
          mediaFps != null
        ? (cadenceConversion(beforeRecipeFps, mediaFps) ?? 'native')
        : 'native';
    const compositionMethod =
      playbackFps === null
        ? 'unknown'
        : (cadenceConversion(playbackFps, compositionFps) ?? recipeMethod);
    const source = sourceWindowReport(clip.sourceIn, clip.sourceOut, media);
    const firstStep = steps?.[0]?.parameters;
    let originalSource;
    if (
      recipe &&
      ((cadenceIndex === 1 && interpolation === 'interpolateFrames') ||
        steps?.length === 1) &&
      firstStep?.type === 'trim' &&
      firstStep.clock === 'picture' &&
      recipe.steps
        .slice(2)
        .every(({ parameters }) =>
          parameters.type === 'trim'
            ? parameters.clock === 'picture'
            : [
                'crop',
                'resize',
                'denoise',
                'superResolution',
                'normalizeAudio',
              ].includes(parameters.type),
        )
    ) {
      let original = originalMetadata.get(recipe.source);
      if (!original) {
        original = await probeMedia(recipe.source, signal);
        originalMetadata.set(recipe.source, original);
      }
      originalSource = sourceWindowReport(
        originalRecipeTime(clip.sourceIn, recipe),
        originalRecipeTime(clip.sourceOut, recipe),
        original,
      );
    }
    const sampling = {
      pending: pendingSources.has(layer.path),
      recipe,
      interpolationStep: interpolation ? cadenceIndex : undefined,
    };
    const sample = cutSamples && (await cutSamples(layer, sampling));
    const transitions = [];
    if (cutSamples)
      for (const transition of plan.visualTransitions ?? []) {
        for (const transitionLayer of transition.layers) {
          if (transitionLayer.clipId !== layer.clipId) continue;
          transitions.push({
            direction: transitionLayer.ramp.direction,
            ...(transitionLayer.retiming && {
              source: sourceWindowReport(
                transitionLayer.retiming.sourceIn,
                transitionLayer.retiming.sourceOut,
                media,
              ),
            }),
            ...(await cutSamples(transitionLayer, sampling)),
          });
        }
      }
    shots.push({
      clipId: layer.clipId,
      assetId: clip.assetId,
      startFrame: layer.timelineStartFrame,
      frameCount: layer.frameCount,
      startSeconds: layer.timelineStartFrame / compositionFps,
      sourceFps: recipe ? recipe.sourceFrameRate : mediaFps,
      mediaFps,
      method:
        deliveryMethod === 'same-grid' ? compositionMethod : deliveryMethod,
      compositionMethod,
      deliveryMethod,
      source,
      ...(originalSource && { originalSource }),
      ...(sample && { cutSamples: sample }),
      ...(transitions.length > 0 && { transitionSamples: transitions }),
      ...(interpolation && { interpolation }),
    });
  }
  return {
    planVersion: 1,
    ok:
      !deliveryBlocked &&
      (sourceCoverage?.ok ?? true) &&
      timeline.color.sources.every((source) => !source.issue),
    definitionPath: video.path,
    output: resolve(output),
    width: outputWidth,
    height: outputHeight,
    frameCount: outputFrameCount,
    composition,
    delivery: deliveryFormat,
    color: timeline.color,
    shots,
    stills,
    ...(audioReuse && { audioReuse: audioReuse.report }),
    ...(sourceCoverage && { sourceCoverage }),
    encoder,
    encoderReadiness: checkEncoders
      ? ('checked' as const)
      : ('not-checked' as const),
    recipes: recipeSteps.sort(
      (a, b) => a.assetId.localeCompare(b.assetId) || a.step - b.step,
    ),
    pictureRanges,
    pictureScheduling: {
      processTimeoutSeconds: 600,
      recommendedMaxRangeFrames: timeline.pictureRangeLimit,
      workers: timeline.pictureWorkers,
      ...(!cache &&
        pictureRanges.some(({ timeoutRisk }) => timeoutRisk) && {
          suggestion:
            'Use --picture-cache to split large picture ranges and keep completed work.',
        }),
    },
    ...(savedPicture && { savedPicture }),
    storage: {
      estimated: true,
      estimateKind: 'conservative-allocation-model',
      peakScratchBytes,
      estimatedDeliveryBytes: delivery,
      components,
      stages,
      observed: {
        verifiedRecipeMediaBytes: recipeSteps.reduce(
          (sum, step) => sum + (step.observedBytes ?? 0),
          0,
        ),
        verifiedPictureMediaBytes: observedPictureBytes,
        ...(existingDelivery?.isFile() && {
          existingDeliveryBytes: existingDelivery.size,
        }),
        ...(existingReport?.isFile() && {
          existingReportBytes: existingReport.size,
        }),
      },
      ...(scratchBudgetBytes !== undefined && {
        budget: {
          limitBytes: scratchBudgetBytes,
          accounting: 'cumulative-metered-writes',
        },
      }),
      method:
        'Sum of estimated overlapping allocations using raw lossless frame equivalents, source file sizes and bitrate or 0.1 bits per pixel per delivery frame. Compression, filesystem cloning and staging can change actual use.',
      filesystems: await Promise.all(requestedDirectories.map(freeSpace)),
    },
    warnings: timeline.warnings,
  };
}
