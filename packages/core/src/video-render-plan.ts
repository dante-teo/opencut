import { sourceDelivery } from './source-delivery.js';
import {
  indexVideoSources,
  videoResolutionReport,
} from './video-resolution.js';
import { evaluateVisual } from '@opencut/shared';
import { estimateStorage, storageStages } from './render-storage.js';
import { lstat, realpath, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as Media from '@opencut/media';
import { compileVideoInput, targetProcessing } from './video-files.js';
import { compiledExecutionPlan } from './video-compiler.js';
import { findMediaEntry, mediaCacheMissReason } from './video-media-cache.js';
import { deliveryWork, inspectPictureRanges } from './render-range-plan.js';
import { hashJson, ifPresent, missing } from './video-integrity.js';
import { requireSourceIdentity } from './video-input.js';
import { processingSettings, type RecipePlanStep } from './video-processing.js';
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

export async function planVideoRender(
  file: string,
  output: string,
  {
    processing: requestedProcessing,
    params,
    audioMixEdit,
    musicSelection,
    audioMixCacheDirectory,
    approvedAudio,
    copyApprovedAudio,
    sourceMatch,
    burnSubtitles = true,
    pictureCacheDirectory,
    sourceSamples,
    skipEncoderProbe,
    scratchBudgetBytes,
    quality = 'quality',
    ...controls
  }: VideoRenderOptions & {
    copyApprovedAudio?: boolean | undefined;
    approvedAudio?: string | undefined;
    sourceSamples?: boolean | readonly number[] | undefined;
    skipEncoderProbe?: boolean | undefined;
    scratchBudgetBytes?: number | undefined;
  } = {},
) {
  const signal = controls.signal ?? new AbortController().signal;
  const recipeSteps: RecipePlanStep[] = [];
  const pendingSources = new Map<string, string>();
  const authoredPaths = controls.overwrite ? new Set<string>() : undefined;
  const processing = targetProcessing(file, requestedProcessing);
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
  const matched =
    sourceMatch && (await sourceDelivery(video, compiled, sourceMatch, signal));
  if (matched) Object.assign(controls, matched.settings);
  const audioReuse =
    approvedAudio === undefined
      ? undefined
      : await inspectVideoAudioReuse(
          video,
          compiled,
          { ...controls, output, signal },
          approvedAudio,
          pendingSources,
          copyApprovedAudio,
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
    throw new Media.MediaError(
      'Picture cache paths cannot contain line breaks.',
    );
  const timeline = await Media.inspectTimelineRender(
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
          backend: await Media.recipeBackendVersion(signal),
          sourceIdentity(path: string) {
            if (pendingSources.has(path)) return path;
            return requireSourceIdentity(
              path,
              video.sourceIdentity(path),
              'picture render planning',
            );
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
  const {
    pictureRanges,
    pictureCacheSummary,
    pictureFramesToBuild,
    observedBytes,
  } = await inspectPictureRanges(
    timeline,
    cache,
    savedPicture?.status === 'reuse',
    signal,
  );
  observedPictureBytes += observedBytes;
  const deliveryBlocked =
    audioBlocked ||
    savedPicture?.status === 'blocked' ||
    sourceCoverage?.ok === false ||
    timeline.color.sources.some((source) => !!source.issue);
  const work = deliveryWork(
    pictureCacheSummary,
    deliveryBlocked,
    savedPicture?.status === 'reuse',
    !!audioReuse,
  );
  const checkEncoders = !deliveryBlocked && !skipEncoderProbe;
  if (checkEncoders)
    await Media.checkRenderEncoders(
      [
        ...(work.videoEncoding === 'encode' ? [timeline.encoder.name] : []),
        ...(work.audio === 'mix-and-encode' ? ['aac'] : []),
        ...((cache ? pictureFramesToBuild > 0 : timeline.requiresFfv1)
          ? ['ffv1']
          : []),
      ],
      signal,
    );
  const recipeRoot = processingSettings(processing).directory;
  const outputDirectory = dirname(resolve(output));
  const scratchDirectory = await Media.outputScratchRoot(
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
    ...plan.audioClips.flatMap((clip) => {
      const { stemRoute } = clip as NonNullable<
        import('@opencut/media').VideoTimelineOptions['audioClips']
      >[number];
      return [
        clip.path,
        ...(stemRoute?.inputs.map((input) => input.path) ?? []),
      ];
    }),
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
  const pictureWorkers =
    scratchBudgetBytes === undefined ? timeline.pictureWorkers : 1;
  const { delivery, components, peakScratchBytes } = estimateStorage({
    plan,
    timeline,
    controls,
    sourceCopies,
    recipeOutputs,
    audioReuse,
    pictureFramesToBuild,
    splitPicture: pictureRanges.length > 1,
    ...(timeline.cacheBeforeScale && {
      rgbCache: { workers: pictureWorkers, ranges: pictureRanges },
    }),
    cache,
    savePicture: savedPicture?.status === 'save',
  });
  const stages = storageStages({
    components,
    delivery,
    deliveryBlocked,
    savePicture: savedPicture?.status === 'save',
    scratchDirectory,
    recipeRoot,
    receipts: buildReceiptsDirectory(recipeRoot),
    cache,
    graphics: cache
      ? resolve(pictureCacheDirectory!, 'graphics-v1')
      : undefined,
    audioMix:
      audioMixCacheDirectory && components.audioIntermediates
        ? resolve(audioMixCacheDirectory, 'audio-mix-v1')
        : undefined,
    layout: video.layoutAssertions?.length ? tmpdir() : undefined,
    paths: [resolve(output), deliveryReportPath(output)],
  });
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
  const sources = indexVideoSources(video);
  const resolution = videoResolutionReport(
    video,
    plan,
    deliveryFormat,
    pendingSources,
    sources,
  );
  const { clips, recipes } = sources;
  const compositionFps =
    composition.frameRate.numerator / composition.frameRate.denominator;
  const deliveryFps = outputFrameRate.numerator / outputFrameRate.denominator;
  const deliveryMethod =
    cadenceConversion(compositionFps, deliveryFps) ?? 'same-grid';
  const requested =
    typeof sourceSamples === 'boolean' ? undefined : sourceSamples;
  if (
    requested &&
    (!requested.length ||
      requested.length > 128 ||
      requested.some(
        (frame) =>
          !Number.isSafeInteger(frame) ||
          frame < 0 ||
          frame >= outputFrameCount,
      ))
  )
    throw new Media.MediaError(
      `Choose 1 to 128 source sample frames within [0, ${outputFrameCount}).`,
    );
  const untraced = new Set(requested);
  const cutSamples =
    sourceSamples &&
    planCutSamples(
      video,
      composition.frameRate,
      outputFrameRate,
      signal,
      frameIndex,
      requested,
    );
  const originalMetadata = new Map<
    string,
    Awaited<ReturnType<typeof Media.probeMedia>>
  >();
  const shots = [];
  const stills = [];
  for (const layer of plan.visualClips) {
    if (!layer.path || layer.graphic || layer.freezeFrame) continue;
    const clip = clips.get(layer.clipId);
    const media = plan.sourceMetadata.get(layer.path);
    if (media?.video && Media.isStillImage(media) && clip?.assetId) {
      const oriented = Media.orientedSource(media.video);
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
        original = await Media.probeMedia(recipe.source, signal);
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
    if (sample)
      for (const frame of sample.frames) untraced.delete(frame.outputFrame);
    const transitions = [];
    if (cutSamples)
      for (const transition of plan.visualTransitions ?? []) {
        for (const transitionLayer of transition.layers) {
          if (transitionLayer.clipId !== layer.clipId) continue;
          const transitionSample = await cutSamples(transitionLayer, sampling);
          if (!transitionSample) continue;
          for (const frame of transitionSample.frames)
            untraced.delete(frame.outputFrame);
          transitions.push({
            direction: transitionLayer.ramp.direction,
            ...(transitionLayer.retiming && {
              source: sourceWindowReport(
                transitionLayer.retiming.sourceIn,
                transitionLayer.retiming.sourceOut,
                media,
              ),
            }),
            ...transitionSample,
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
    ...(requested && {
      sourceSampleRequest: {
        frames: requested,
        withoutVideoLayer: [...untraced],
      },
    }),
    ok: !deliveryBlocked,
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
    recipes: recipeSteps.toSorted(
      (a, b) => a.assetId.localeCompare(b.assetId) || a.step - b.step,
    ),
    pictureRanges,
    pictureInputs: pictureInputs(video, pictureRanges),
    deliveryWork: work,
    pictureCacheSummary,
    pictureScheduling: {
      processTimeoutSeconds: 600,
      recommendedMaxRangeFrames: timeline.pictureRangeLimit,
      workers: pictureWorkers,
      ...(timeline.cacheBeforeScale && {
        losslessCache: {
          width: plan.width,
          height: plan.height,
          pixelFormat: 'bgra',
        },
      }),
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
    videoResolution: resolution.videoResolution,
    warnings: [
      ...(matched?.warnings ?? []),
      ...timeline.warnings,
      ...resolution.warnings,
    ],
  };
}

export function pictureInputs(
  video: Pick<
    import('./video-compiler.js').CompiledVideo,
    'graphicInputsFor' | 'definition' | 'path'
  >,
  ranges: Awaited<ReturnType<typeof inspectPictureRanges>>['pictureRanges'],
) {
  const ids = new Set(
    ranges.flatMap(
      (range) =>
        range.dependencies?.layers.flatMap((layer) => layer.assetId ?? []) ??
        [],
    ),
  );
  return [...ids].flatMap((assetId) => {
    const asset = video.definition.assets?.[assetId];
    if (asset?.kind !== 'graphic') return [];
    const root = dirname(video.path);
    const resources = new Set(
      Object.values(
        asset.renderer === 'svg'
          ? (asset.fonts ?? {})
          : (asset.resources ?? {}),
      ).map((file) => resolve(root, file)),
    );
    const runtime: string[] = [];
    const inputs = video
      .graphicInputsFor(assetId)
      .flatMap(({ path, fingerprint, kind, identity }) => {
        if (!fingerprint && asset.renderer !== 'external') return [];
        if (kind === 'graphic-runtime') {
          runtime.push(fingerprint?.sha256 ?? hashJson([path, identity]));
          return [];
        }
        const role = /\.(ttf|otf|woff2?)$/i.test(path)
          ? 'font'
          : resources.has(path)
            ? 'resource'
            : asset.path && resolve(root, asset.path) === path
              ? 'entry'
              : 'import';
        return [
          {
            path,
            role,
            ...(fingerprint ? { sha256: fingerprint.sha256 } : { identity }),
          },
        ];
      })
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const sampledAssets =
      'mediaFrames' in asset && asset.mediaFrames
        ? Object.entries(asset.mediaFrames).map(([alias, frame]) => ({
            alias,
            assetId: frame.asset,
            offset: frame.offset,
          }))
        : [];
    return [
      {
        assetId,
        renderer: asset.renderer,
        inputs,
        ...(runtime.length && { runtimeKey: hashJson(runtime.sort()) }),
        ...(sampledAssets.length && { sampledAssets }),
      },
    ];
  });
}
