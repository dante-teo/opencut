import {
  animatedProperties,
  canvasColorPattern,
  maximumVisualScale,
  maxTimelineClips,
  visualDefaults,
  visualRanges,
} from '@opencut/shared';
import type { RenderTimeMapping, TransitionRamp } from '@opencut/shared';
import type { AudioRenderClip } from './audio-graph.js';
import { MediaError } from './media-error.js';
import { nativeKernels } from './native-kernels.js';
import type { VideoTimelineOptions, VisualTimelineClip } from './render.js';

function inRange(value: number, min: number, max: number) {
  return Number.isFinite(value) && value >= min && value <= max;
}

function validTransform(clip: VisualTimelineClip) {
  return animatedProperties.every((property) => {
    const [min, max] = visualRanges[property];
    return inRange(clip[property] ?? visualDefaults[property], min, max);
  });
}

function validFrameRange(
  {
    timelineStartFrame,
    sourceStartFrame,
    frameCount,
  }: Pick<
    AudioRenderClip,
    'timelineStartFrame' | 'sourceStartFrame' | 'frameCount'
  >,
  timelineLength: number,
  minimumFrames: number,
) {
  return (
    Number.isSafeInteger(timelineStartFrame) &&
    timelineStartFrame >= 0 &&
    Number.isSafeInteger(sourceStartFrame) &&
    sourceStartFrame >= 0 &&
    Number.isSafeInteger(frameCount) &&
    frameCount >= minimumFrames &&
    Number.isSafeInteger(sourceStartFrame + frameCount) &&
    timelineStartFrame + frameCount <= timelineLength
  );
}

function validSegment(
  segment: NonNullable<VideoTimelineOptions['segments']>[number],
) {
  if (!Number.isSafeInteger(segment.frameCount) || segment.frameCount <= 0)
    return false;
  if (segment.kind === 'gap') return true;
  return (
    segment.kind === 'clip' &&
    Number.isSafeInteger(segment.sourceStartFrame) &&
    segment.sourceStartFrame >= 0 &&
    Number.isSafeInteger(segment.sourceStartFrame + segment.frameCount)
  );
}

function validVisualPlan(options: VideoTimelineOptions) {
  const { width, height, frameCount } = options;
  if (options.visualClips === undefined) {
    const segments = options.segments ?? [];
    return (
      segments.length > 0 &&
      segments.length <= maxTimelineClips &&
      segments.every(validSegment) &&
      segments.reduce((sum, segment) => sum + segment.frameCount, 0) ===
        frameCount
    );
  }
  if (options.segments !== undefined) return false;
  const layers = options.visualClips;
  if (layers.filter((clip) => !clip.subtitle).length > maxTimelineClips)
    return false;
  return layers.every((clip) => {
    if (!validFrameRange(clip, frameCount, 1)) return false;
    if (
      clip.retiming !== undefined &&
      (!clip.retiming || !validSourceOrigin(clip.retiming))
    )
      return false;
    if (
      clip.sourceWindow !== undefined &&
      (clip.fit === undefined || clip.text || clip.graphic)
    )
      return false;
    if (!validTransform(clip)) return false;
    if (
      !clip.text &&
      Math.max(width, height) *
        maximumVisualScale(clip, clip.animation?.keyframes) >
        8192
    )
      return false;
    return ['contain', 'cover', 'stretch'].includes(clip.fit ?? 'contain');
  });
}

function validAudioClip(clip: AudioRenderClip, frameCount: number) {
  return (
    validFrameRange(clip, frameCount, clip.retiming ? 0 : 1) &&
    clip.retiming !== null &&
    clip.fadeIn !== null &&
    clip.fadeOut !== null &&
    inRange(clip.volume, 0, 1) &&
    typeof clip.muted === 'boolean' &&
    typeof clip.required === 'boolean' &&
    (clip.channelMode === undefined || clip.channelMode === 'mono-center')
  );
}

export function validateRenderOptions(options: VideoTimelineOptions): void {
  if (
    !nativeKernels().validRenderCanvas(options) ||
    (options.backgroundColor !== undefined &&
      !canvasColorPattern.test(options.backgroundColor)) ||
    !validVisualPlan(options) ||
    (options.audioClips?.length ?? 0) > maxTimelineClips ||
    options.audioClips?.some(
      (clip) => !validAudioClip(clip, options.frameCount),
    ) ||
    !validTimelineClocks(options)
  )
    throw new MediaError(
      'Invalid video render plan: use positive integer frame counts, even sides up to 3840 (at most 3840x2160 pixels), 1–120 fps, at most 128 non-subtitle visual or audio clips (or 128 legacy segments), valid transforms and #RRGGBB[AA]/transparent background, and 600 seconds.',
    );
}

export function validSourceOrigin(
  retiming: NonNullable<VisualTimelineClip['retiming']>,
) {
  return (
    Number.isSafeInteger(retiming.sourceOriginNs) &&
    (retiming.localSourceOriginNs === undefined ||
      Number.isSafeInteger(retiming.localSourceOriginNs))
  );
}

function validTimelineClocks(options: VideoTimelineOptions) {
  const picture: RenderTimeMapping[] = [];
  for (const clip of options.visualClips ?? [])
    if (clip.retiming) picture.push(clip.retiming);
  const audio = (options.audioClips ?? []).filter(
    ({ retiming, fadeIn, fadeOut }) =>
      retiming !== undefined || fadeIn !== undefined || fadeOut !== undefined,
  );
  return validateRenderClocks(picture, audio, options.frameRate);
}

export function validateRenderClocks(
  picture: RenderTimeMapping[],
  audio: AudioRenderClip[],
  rate: VideoTimelineOptions['frameRate'],
) {
  if (!picture.length && !audio.length) return true;
  try {
    return nativeKernels().validRenderClocks(picture, audio, rate);
  } catch {
    // Preserve the render-plan diagnostic for malformed objects at the
    // JavaScript boundary, including a missing rational member.
    return false;
  }
}

export function indexRenderTransitions(
  transitions: NonNullable<VideoTimelineOptions['visualTransitions']>,
  visualClips: VisualTimelineClip[],
  frameCount: number,
  frameRate: VideoTimelineOptions['frameRate'],
) {
  const clipIds = new Set(
    transitions.length ? visualClips.map(({ clipId }) => clipId) : [],
  );
  const windows = new Map<string, TransitionRamp[]>();
  const transitionTimings: RenderTimeMapping[] = [];
  for (const transition of transitions) {
    const [first, second] = transition.layers;
    const ramp = first?.ramp;
    if (
      !ramp ||
      transition.layers.length > 2 ||
      transition.layers.at(-1)?.clipId !== transition.afterClipId ||
      (second &&
        (ramp.direction !== 'out' ||
          second.ramp.direction !== 'in' ||
          first.clipId === second.clipId)) ||
      !Number.isSafeInteger(ramp.startFrame) ||
      !Number.isSafeInteger(ramp.endFrame) ||
      ramp.startFrame < 0 ||
      ramp.endFrame > frameCount ||
      ramp.endFrame - ramp.startFrame < 2 ||
      transition.layers.some(
        (layer) =>
          !clipIds.has(layer.clipId) ||
          (layer.retiming && !validSourceOrigin(layer.retiming)) ||
          layer.timelineStartFrame !== ramp.startFrame ||
          layer.frameCount !== ramp.endFrame - ramp.startFrame ||
          layer.ramp.startFrame !== ramp.startFrame ||
          layer.ramp.endFrame !== ramp.endFrame ||
          !['in', 'out'].includes(layer.ramp.direction),
      )
    )
      throw new MediaError('Invalid video transition render plan.');
    for (const layer of transition.layers) {
      if (layer.retiming) transitionTimings.push(layer.retiming);
      const ranges = windows.get(layer.clipId) ?? [];
      ranges.push(ramp);
      windows.set(layer.clipId, ranges);
    }
  }
  if (!validateRenderClocks(transitionTimings, [], frameRate))
    throw new MediaError('Invalid video transition render plan.');
  const byOwner = Map.groupBy(
    transitions,
    (transition) => transition.afterClipId,
  );
  return { byOwner, windows };
}
