import { usesLayerTransform } from '@opencut/shared';
import type { TimelinePlan, RenderControls } from '@opencut/media';
import type { CompiledVideo } from './video-compiler.js';

type Plan = Awaited<ReturnType<CompiledVideo['resolveRender']>>;
type EstimateInputs = {
  plan: Pick<
    Plan,
    | 'width'
    | 'height'
    | 'visualClips'
    | 'visualTransitions'
    | 'professionalMix'
    | 'musicComparison'
    | 'audioClips'
  >;
  timeline: Pick<
    TimelinePlan,
    | 'outputWidth'
    | 'outputHeight'
    | 'durationSeconds'
    | 'outputFrameCount'
    | 'encoder'
  >;
  controls: Pick<
    RenderControls,
    'audioBitrateKbps' | 'audioSampleRate' | 'audioChannels'
  >;
  sourceCopies: number;
  recipeOutputs: number;
  audioReuse: { approvedBytes?: number | undefined } | undefined;
  pictureFramesToBuild: number;
  splitPicture: boolean;
  rgbCache?: {
    workers: number;
    ranges: {
      startFrame: number;
      endFrame: number;
      status: 'reuse' | 'rebuild';
    }[];
  };
  cache: string | undefined;
  savePicture: boolean;
};

export function estimateStorage({
  plan,
  timeline,
  controls,
  sourceCopies,
  recipeOutputs,
  audioReuse,
  pictureFramesToBuild,
  splitPicture,
  rgbCache,
  cache,
  savePicture,
}: Readonly<EstimateInputs>) {
  const {
    outputWidth,
    outputHeight,
    durationSeconds,
    outputFrameCount,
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
    cache || splitPicture
      ? (rgbCache
          ? plan.width * plan.height * 4
          : outputWidth * outputHeight * 1.5) * pictureFramesToBuild
      : 0;
  const transforms: { start: number; end: number }[] = [];
  let transformedFrames = 0;
  let hasGraphics = false;
  function inspectLayer(clip: Plan['visualClips'][number]) {
    if (clip.graphic) hasGraphics = true;
    if (
      clip.graphic ||
      clip.grade ||
      clip.crop ||
      'ramp' in clip ||
      usesLayerTransform(clip.rotation, !!clip.animation)
    ) {
      if (rgbCache)
        transforms.push({
          start: clip.timelineStartFrame,
          end: clip.timelineStartFrame + clip.frameCount,
        });
      else transformedFrames += clip.frameCount;
    }
  }
  if (pictureFramesToBuild) {
    for (const clip of plan.visualClips) inspectLayer(clip);
    for (const transition of plan.visualTransitions ?? [])
      for (const layer of transition.layers) inspectLayer(layer);
  }
  if (rgbCache && transforms.length) {
    transformedFrames = rgbCache.ranges
      .filter((range) => range.status === 'rebuild')
      .map(({ startFrame, endFrame }) =>
        transforms.reduce(
          (sum, { start, end }) =>
            sum +
            Math.max(0, Math.min(end, endFrame) - Math.max(start, startFrame)),
          0,
        ),
      )
      .sort((a, b) => b - a)
      .slice(0, rgbCache.workers)
      .reduce((sum, n) => sum + n, 0);
  }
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
      cache && pictureFramesToBuild && hasGraphics
        ? Math.min(256 * 1024 ** 2, transformIntermediates)
        : 0,
    stagedDelivery: delivery * (savePicture ? 2 : 1),
  };
  const peakScratchBytes = Object.values(components).reduce(
    (sum, bytes) => sum + bytes,
    0,
  );
  return { delivery, components, peakScratchBytes };
}

type StageInputs = Pick<
  ReturnType<typeof estimateStorage>,
  'components' | 'delivery'
> & {
  deliveryBlocked: boolean;
  savePicture: boolean;
  scratchDirectory: string;
  recipeRoot: string;
  receipts: string;
  cache: string | undefined;
  graphics: string | undefined;
  audioMix: string | undefined;
  layout: string | undefined;
  paths: string[];
};

export function storageStages({
  components,
  delivery,
  deliveryBlocked,
  savePicture,
  scratchDirectory,
  recipeRoot,
  receipts,
  cache,
  graphics,
  audioMix,
  layout,
  paths,
}: Readonly<StageInputs>) {
  const {
    sourceCopies,
    recipeOutputs,
    audioIntermediates,
    pictureIntermediates,
    transformIntermediates,
    approvedAudioSnapshot,
  } = components;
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
  type Reclaim =
    'automatic' | 'manual-review' | 'reviewed-recipe-cleanup' | 'protected';
  function stage(
    stage: string,
    estimatedBytes: number | null,
    directory: string | undefined,
    reclaim: Reclaim = 'automatic',
  ) {
    const lifecycle = reclaim === 'automatic' ? temporary : persistent;
    return { stage, directory, estimatedBytes, lifecycle, reclaim };
  }
  return [
    stage('source-snapshots', sourceCopies, scratchDirectory),
    approvedAudioSnapshot
      ? stage(
          'approved-audio-snapshot',
          approvedAudioSnapshot,
          scratchDirectory,
        )
      : null,
    stage(
      'recipe-outputs',
      recipeOutputs,
      recipeRoot,
      'reviewed-recipe-cleanup',
    ),
    stage('build-receipts', null, receipts, 'protected'),
    stage(
      'layer-and-audio-intermediates',
      transformIntermediates + audioIntermediates,
      scratchDirectory,
    ),
    stage(
      'picture-ranges',
      pictureIntermediates,
      cache || scratchDirectory,
      cache ? 'manual-review' : 'automatic',
    ),
    graphics
      ? stage(
          'graphic-frame-cache',
          components.graphicsCache,
          graphics,
          'manual-review',
        )
      : null,
    savePicture
      ? stage('saved-picture', delivery, cache, 'manual-review')
      : null,
    audioMix ? stage('audio-mix-cache', null, audioMix, 'manual-review') : null,
    layout ? stage('layout-checks', null, layout) : null,
    stage('delivery-staging', delivery, scratchDirectory),
    {
      stage: 'delivery',
      paths,
      estimatedBytes: delivery,
      lifecycle: {
        success: 'published',
        failure: 'previous-delivery-preserved',
        cancellation: 'previous-delivery-preserved',
      },
      reclaim: 'protected',
    },
  ]
    .filter((entry) => entry !== null)
    .map((stage) => ({
      ...stage,
      writes: !deliveryBlocked && stage.estimatedBytes !== 0,
    }));
}
