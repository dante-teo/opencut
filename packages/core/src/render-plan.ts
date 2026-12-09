import { nativeKernels } from '@opencut/media/native-kernels';
import { checkVisualGroups } from './visual-groups.js';
import { maximumVisualScale, maxTimelineClips } from '@opencut/shared';
import type {
  ProfessionalMix,
  RenderTimeMapping,
  TransitionRamp,
  VisualAnimation,
} from '@opencut/shared';
import type { GraphicProps } from './video-graphics-contract.js';
import type {
  GraphicLayer,
  VideoTimelineOptions,
  VisualTimelineClip,
} from '@opencut/media';
import {
  clipSourceTime,
  clipSpeed,
  sourceOriginNanoseconds,
} from './clip-timing.js';
import { requireProject } from './project.js';
import type { Project, TimelineClip } from './project.js';
import { continuesMediaRun, resolveValidatedTimeline } from './evaluation.js';
import { stillAsset } from './transitions.js';
import type { ResolvedMediaClip } from './evaluation.js';
import { resolveAudioFade } from './audio.js';
import { compareTimes, frameTime } from './time.js';
import type { FrameRate, RationalTime } from './time.js';

export class RenderError extends Error {
  override name = 'RenderError';
}

interface VisualRenderProperties {
  sourceWindow?: NonNullable<
    NonNullable<TimelineClip['visual']>['sourceWindow']
  >;
  crop?: NonNullable<NonNullable<TimelineClip['visual']>['crop']>;
  grade?: NonNullable<TimelineClip['grade']>;
  clipId: string;
  trackId?: string;
  timelineStartFrame: number;
  sourceStartFrame: number;
  retiming?: RenderTimeMapping & {
    sourceOriginNs: number;
    localSourceOriginNs: number;
  };
  frameCount: number;
  x: number;
  y: number;
  scale: number;
  opacity: number;
  rotation?: number;
  animation?: VisualAnimation;
  fit: 'contain' | 'cover' | 'stretch';
}

export type VisualRenderClip = VisualRenderProperties &
  (
    | {
        assetId: string;
        freezeFrame?: RationalTime;
        graphicProps?: NonNullable<TimelineClip['graphicProps']>;
        text?: never;
        subtitle?: never;
      }
    | {
        text: NonNullable<TimelineClip['text']>;
        assetId?: never;
        subtitle?: true;
        subtitleCueId?: string;
      }
  );

export interface ProjectRenderPlan extends Pick<
  VideoTimelineOptions,
  'musicComparison' | 'visualGroups'
> {
  width: number;
  height: number;
  backgroundColor: string;
  frameRate: FrameRate;
  frameCount: number;
  /** Bottom to top, by track array order, then timeline start. */
  visualClips: VisualRenderClip[];
  audioClips: AudioRenderClip[];
  professionalMix?: ProfessionalMix;
  visualTransitions?: Array<{
    afterClipId: string;
    layers: Array<
      Extract<VisualRenderClip, { assetId: string }> & { ramp: TransitionRamp }
    >;
  }>;
}

export interface AudioRenderClip extends Omit<
  NonNullable<VideoTimelineOptions['audioClips']>[number],
  'path' | 'musicGainDb'
> {
  assetId: string;
}

export function frameAtOrAfter(time: RationalTime, rate: FrameRate): number {
  return nativeKernels().framePosition(time, rate).ceil;
}

/** Pure compilation from saved-model semantics to ordered, integer-frame segments. */
export function planProjectRender(
  project: Project,
  options?: { burnSubtitles?: boolean | undefined },
): ProjectRenderPlan {
  return planValidatedProjectRender(requireProject(project), options);
}

export function planValidatedProjectRender(
  project: Project,
  { burnSubtitles = true }: { burnSubtitles?: boolean | undefined } = {},
): ProjectRenderPlan {
  checkVisualGroups(project);
  const timeline = resolveValidatedTimeline(project);
  const groupedTracks = new Set(
    project.visualGroups?.flatMap(({ tracks }) => tracks),
  );
  if (
    project.settings.durationFrames === undefined &&
    !timeline.clips.some((clip) => clip.trackType === 'video') &&
    !project.subtitles?.cues.length
  )
    throw new RenderError(
      'Video tracks are empty. Add a video, image or text clip before rendering.',
    );
  if (project.clips.length > maxTimelineClips)
    throw new RenderError(
      `Rendering supports at most ${maxTimelineClips} clips across all tracks. Render a smaller project.`,
    );
  const { width, height } = project.settings;
  if (
    width < 2 ||
    height < 2 ||
    width > 3840 ||
    height > 3840 ||
    width * height > 3840 * 2160 ||
    width % 2 ||
    height % 2
  )
    throw new RenderError(
      'H.264 rendering requires even dimensions: each side 2–3840, at most 3840×2160 pixels. Update project settings.',
    );
  let { numerator, denominator } = project.settings.frameRate;
  let a = numerator;
  let b = denominator;
  while (b) [a, b] = [b, a % b];
  numerator /= a;
  denominator /= a;
  const frameRate = { numerator, denominator };
  if (
    numerator > 2147483647 ||
    denominator > 2147483647 ||
    numerator < denominator ||
    numerator > 120 * denominator
  )
    throw new RenderError(
      'Rendering requires an FFmpeg-compatible rational frame rate between 1 and 120 fps. Update project settings.',
    );
  const visualClips: VisualRenderClip[] = [];
  const audioClips: AudioRenderClip[] = [];
  const audioTracks = new Map(project.tracks.map((track) => [track.id, track]));
  if (compareTimes(timeline.duration, { numerator: 600, denominator: 1 }) > 0)
    throw new RenderError(
      'Rendering supports at most 600 seconds. Shorten the timeline.',
    );
  const sampledFrame = (time: RationalTime) => {
    // Both fractions were validated. Use exact integer division locally when
    // their products fit, and the native wide-integer clock for larger values.
    const ticks = time.numerator * numerator;
    const unit = time.denominator * denominator;
    if (!Number.isSafeInteger(ticks) || !Number.isSafeInteger(unit))
      return frameAtOrAfter(time, frameRate);
    const remainder = ticks % unit;
    return (ticks - remainder) / unit + Number(remainder !== 0);
  };
  const totalFrames = sampledFrame(timeline.duration);
  if (BigInt(totalFrames) * BigInt(denominator) > 600n * BigInt(numerator))
    throw new RenderError(
      'Rendering supports at most 600 seconds after frame sampling. Shorten the timeline.',
    );
  const freezes = new Map(
    project.assets.flatMap(({ id, freezeFrame }) =>
      freezeFrame ? [[id, freezeFrame] as const] : [],
    ),
  );
  let previousMedia: ResolvedMediaClip | undefined;
  let tempoRunId: string | undefined;
  for (const clip of timeline.clips) {
    if (clip.kind === 'text') {
      if (clip.subtitle && !burnSubtitles) continue;
      const start = sampledFrame(clip.timelineStart);
      const end = sampledFrame(clip.timelineEnd);
      if (end > start)
        visualClips.push({
          clipId: clip.id,
          ...(groupedTracks.has(clip.trackId) && { trackId: clip.trackId }),
          text: clip.text,
          ...(clip.subtitle && { subtitle: true }),
          ...(clip.subtitleCueId && { subtitleCueId: clip.subtitleCueId }),
          timelineStartFrame: start,
          sourceStartFrame: 0,
          frameCount: end - start,
          ...clip.visual,
          ...(clip.keyframes && {
            animation: {
              start: clip.animationStart ?? clip.timelineStart,
              keyframes: clip.keyframes,
            },
          }),
        });
      continue;
    }
    const { start, sourceStart, count, retimed, unsafeEdge } =
      nativeKernels().planClipFrames(
        clip.timelineStart,
        clip.timelineEnd,
        clip.sourceIn,
        clip.sourceOut,
        clip.speed !== undefined,
        frameRate,
      );
    if (unsafeEdge)
      throw new RenderError(
        `Clip '${clip.id}' ${unsafeEdge} exceeds the supported frame range.`,
      );
    const retiming: RenderTimeMapping | undefined = retimed
      ? {
          timelineStart: clip.timelineStart,
          timelineEnd: clip.timelineEnd,
          sourceIn: clip.sourceIn,
          sourceOut: clip.sourceOut,
          speed: clipSpeed(clip),
        }
      : undefined;
    const freezeFrame = freezes.get(clip.assetId);
    if (clip.kind === 'graphic') previousMedia = undefined;
    if (!freezeFrame && clip.kind !== 'graphic') {
      const speed = clipSpeed(clip);
      if (
        !previousMedia ||
        !continuesMediaRun(previousMedia, clip) ||
        previousMedia.detachedAudio !== clip.detachedAudio
      )
        tempoRunId =
          speed.numerator === speed.denominator && !clip.effects?.length
            ? undefined
            : clip.id;
      previousMedia = clip;
      const track = audioTracks.get(clip.trackId);
      const role = track?.audioRole;
      const channelMode =
        track?.channelMode === 'mono-center' ? track.channelMode : undefined;
      audioClips.push({
        ...((role || channelMode) && { trackId: clip.trackId }),
        ...(role && { role }),
        ...(channelMode && { channelMode }),
        clipId: clip.id,
        assetId: clip.assetId,
        timelineStartFrame: start,
        sourceStartFrame: sourceStart,
        frameCount: count,
        ...(retiming || clip.effects?.length
          ? {
              retiming: retiming ?? {
                timelineStart: clip.timelineStart,
                timelineEnd: clip.timelineEnd,
                sourceIn: clip.sourceIn,
                sourceOut: clip.sourceOut,
                speed,
              },
            }
          : {}),
        ...(tempoRunId && { tempoRunId }),
        volume: clip.volume * (clip.trackVolume ?? 1),
        muted: clip.muted || (track?.muted ?? false),
        ...(clip.fadeIn && { fadeIn: resolveAudioFade('fadeIn', clip.fadeIn) }),
        ...(clip.gainKeys && { gainKeys: clip.gainKeys }),
        ...(clip.effects && { effects: clip.effects }),
        ...(clip.fadeOut && {
          fadeOut: resolveAudioFade('fadeOut', clip.fadeOut),
        }),
        required: clip.trackType === 'audio',
        ...(clip.detachedAudio && { padAudio: true }),
      });
    }
    if (clip.trackType === 'video' && count > 0) {
      const visual = clip.visual;
      const maxScale = maximumVisualScale(visual, clip.keyframes);
      if (width * maxScale > 8192 || height * maxScale > 8192)
        throw new RenderError(
          `Clip '${clip.id}' scaled canvas exceeds 8192 pixels per side. Reduce scale.`,
        );
      visualClips.push({
        clipId: clip.id,
        ...(groupedTracks.has(clip.trackId) && { trackId: clip.trackId }),
        assetId: clip.assetId,
        ...(freezeFrame && { freezeFrame }),
        ...(clip.graphicProps && { graphicProps: clip.graphicProps }),
        timelineStartFrame: start,
        sourceStartFrame: sourceStart,
        frameCount: count,
        ...(retiming && {
          retiming: {
            ...retiming,
            sourceOriginNs: sourceOriginNanoseconds(clip),
            localSourceOriginNs: sourceOriginNanoseconds(
              clip,
              frameTime(start, frameRate),
            ),
          },
        }),
        ...visual,
        ...(clip.grade && { grade: clip.grade }),
        ...(clip.keyframes && {
          animation: { start: clip.timelineStart, keyframes: clip.keyframes },
        }),
      });
    }
  }
  const stillAssets = new Set(
    project.assets.filter(stillAsset).map(({ id }) => id),
  );
  const visualById = new Map(visualClips.map((clip) => [clip.clipId, clip]));
  const visualTransitions = timeline.transitions.map((transition) => ({
    afterClipId: transition.ownerId,
    layers: transition.layers.map(({ clip, direction }) => {
      const { start, end, startFrame, endFrame } = transition;
      const visual = visualById.get(clip.id);
      if (!visual?.assetId)
        throw new RenderError(
          `Transition clip '${clip.id}' requires a media or graphic render layer.`,
        );
      return {
        ...visual,
        timelineStartFrame: startFrame,
        sourceStartFrame: 0,
        frameCount: endFrame - startFrame,
        ramp: {
          startFrame,
          endFrame,
          direction,
          ...(transition.style && { style: transition.style }),
        },
        ...(!stillAssets.has(clip.assetId) && {
          retiming: {
            timelineStart: start,
            timelineEnd: end,
            sourceIn: clipSourceTime(clip, start),
            sourceOut: clipSourceTime(clip, end),
            speed: clipSpeed(clip),
            sourceOriginNs: sourceOriginNanoseconds(clip),
            localSourceOriginNs: sourceOriginNanoseconds(
              clip,
              frameTime(startFrame, frameRate),
            ),
          },
        }),
      };
    }),
  }));
  const { musicComparison, professionalMix } = project;
  const ducking = musicComparison?.candidates.find(
    ({ trackId }) => trackId === musicComparison.selected,
  )?.ducking;
  return {
    width,
    height,
    frameRate,
    frameCount: totalFrames,
    backgroundColor: project.settings.backgroundColor ?? '#000000',
    visualClips,
    ...(project.visualGroups?.length && { visualGroups: project.visualGroups }),
    audioClips,
    ...(professionalMix && {
      professionalMix: ducking
        ? {
            ...professionalMix,
            ducking: { ...professionalMix.ducking, ...ducking },
          }
        : professionalMix,
    }),
    ...(musicComparison && {
      musicComparison: {
        candidates: musicComparison.candidates.map(({ trackId }) => trackId),
        selected: musicComparison.selected,
        matchLoudness: musicComparison.matchLoudness ?? false,
      },
    }),
    ...(visualTransitions.length && { visualTransitions }),
  };
}

/** Bind each timeline layer to the source selected by the project compiler. */
export function bindRenderSources(
  {
    visualClips,
    audioClips,
    visualTransitions,
    ...settings
  }: ProjectRenderPlan,
  resolveSource: (
    assetId: string,
    props?: GraphicProps,
  ) => { path: string; graphic?: GraphicLayer },
) {
  return {
    ...settings,
    visualClips: visualClips.map<VisualTimelineClip>((clip) => {
      if (clip.text) return clip;
      const { graphicProps, ...layer } = clip;
      return { ...layer, ...resolveSource(clip.assetId, graphicProps) };
    }),
    audioClips: audioClips.map<AudioRenderClip & { path: string }>((clip) => ({
      ...clip,
      path: resolveSource(clip.assetId).path,
    })),
    ...(visualTransitions?.length && {
      visualTransitions: visualTransitions.map(({ afterClipId, layers }) => ({
        afterClipId,
        layers: layers.map((clip) => ({
          ...clip,
          ...resolveSource(clip.assetId, clip.graphicProps),
        })),
      })),
    }),
  };
}
