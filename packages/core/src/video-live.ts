import { indexById } from '@opencut/shared';
/** Internal bridge between the local preview service and the existing renderer. */
import { resolve, dirname } from 'node:path';
import { nativeKernels } from '@opencut/media/native-kernels';
import { resolveTransition } from './transitions.js';
import { frameAtOrAfter } from './render-plan.js';
import { listValidatedTimeline } from './timeline-view.js';
import { compileDeclaredTimeline } from './video-compiler.js';
import type { Project } from './project.js';
import type { ParsedVideoDefinition } from './video-definition.js';
import {
  compileResolvedVideo,
  evaluateVideoInput,
  prepareEvaluatedVideo,
} from './video-files.js';
import { identifyVideoInput } from './video-input.js';
import { hashJson } from './video-integrity.js';
import { clipSpeed } from './clip-timing.js';
import type { RationalTime } from './time.js';

export type { VideoSourceProbes } from './video-assets.js';

type ThumbnailSource = {
  path: string;
  stream: number;
  sampling:
    | { kind: 'still' }
    | {
        kind: 'video';
        containerStart: number;
        streamStart: number;
        timeBase: RationalTime;
        freeze?: RationalTime;
      };
};

type WaveformSource = {
  path: string;
  stream: number;
  seekOffset: number;
};

export type ClipPreviewSource =
  | { thumbnail: ThumbnailSource; waveform?: never }
  | { waveform: WaveformSource; thumbnail?: never };

type LiveItem = {
  id: string;
  label: string;
  kind: string;
  stable: boolean;
  start: number;
  end: number;
  signature: string;
  anchor?: number;
  thumbnail?: ThumbnailSource;
  waveform?: WaveformSource;
  source?: {
    asset: string;
    identity: string | undefined;
    start: RationalTime;
    end: RationalTime;
    speed: RationalTime;
  };
};

export {
  copyVideoInput,
  identifyVideoInput,
  videoInputIdentity,
} from './video-input.js';
export type { VideoInput } from './video-input.js';
export { previewPinnedVideo } from './video-preview.js';
export { hashJson } from './video-integrity.js';

export async function evaluateLiveVideo(
  file: string,
  options: Parameters<typeof evaluateVideoInput>[1],
) {
  const input = await evaluateVideoInput(file, {
    ...options,
    scriptWorker: {},
  });
  const add = (file: string, kind: 'media' | 'font' | 'graphic') =>
    input.record(identifyVideoInput(resolve(dirname(input.path), file), kind));
  for (const asset of Object.values(input.definition.assets ?? {})) {
    if (asset.path)
      add(asset.path, asset.kind === 'graphic' ? 'graphic' : 'media');
    if (asset.kind === 'graphic') {
      const resources =
        asset.renderer === 'svg' ? asset.fonts : asset.resources;
      for (const file of Object.values(resources ?? {}))
        add(file, asset.renderer === 'svg' ? 'font' : 'graphic');
    }
  }
  for (const font of Object.values(input.definition.fonts ?? {}))
    if ('path' in font) add(font.path, 'font');

  const project = await compileDeclaredTimeline(input, options);
  const timeline = liveTimeline(project, input.definition);
  return {
    timeline,
    empty:
      project.settings.durationFrames === undefined &&
      project.clips.length === 0 &&
      !project.subtitles?.cues.length,
    async resolve(signal: AbortSignal) {
      const controls = { ...options, signal };
      return compileResolvedVideo(
        await prepareEvaluatedVideo(input, controls),
        controls,
      );
    },
  };
}

export function liveTimeline(
  project: Project,
  definition: ParsedVideoDefinition,
  previews?: ReadonlyMap<string, ClipPreviewSource>,
) {
  const { frameRate, width, height } = project.settings;
  const timeline = listValidatedTimeline(project);
  const frame = (time: Parameters<typeof frameAtOrAfter>[0]) =>
    frameAtOrAfter(time, frameRate);
  // The authored and compiled clip arrays have the same track/clip traversal.
  const explicit = new Set(
    definition.tracks.flatMap(({ clips }) =>
      clips.flatMap(({ id }) => (id ? [id] : [])),
    ),
  );
  const assets = indexById(project.assets);
  const sourceKeys = new Map(
    Object.entries(definition.assets ?? {}).map(([id, source]) => [
      id,
      hashJson([
        source.kind,
        source.path,
        source.kind === 'graphic' ? source.renderer : source.freezeFrame,
        source.kind === 'graphic' ? undefined : source.recipe,
      ]),
    ]),
  );
  type TrackKind = ParsedVideoDefinition['tracks'][number]['type'] | 'subtitle';
  const tracks = timeline.tracks.map(({ clips, ...track }, index) => ({
    id: track.id,
    name: track.name,
    kind: definition.tracks[index]!.type as TrackKind,
    stable: definition.tracks[index]!.id !== undefined,
    signature: hashJson(track),
    items: clips.map<LiveItem>(({ timelineStart, timelineEnd, ...clip }) => {
      const asset =
        clip.assetId === undefined ? undefined : assets.get(clip.assetId);
      const preview = previews?.get(clip.id);
      const sampling = preview?.thumbnail?.sampling;
      const still =
        sampling?.kind === 'still' || sampling?.freeze !== undefined;
      return {
        id: 'clip:' + clip.id,
        stable: explicit.has(clip.id),
        label: clip.text?.content ?? asset?.name ?? clip.id,
        kind: clip.text
          ? 'text'
          : asset?.metadata?.kind === 'graphic'
            ? 'graphic'
            : still
              ? 'image'
              : 'clip',
        start: frame(timelineStart),
        end: frame(timelineEnd),
        ...(clip.assetId && {
          source: {
            asset: clip.assetId,
            identity: sourceKeys.get(clip.assetId),
            start: clip.sourceIn,
            end: clip.sourceOut,
            speed: clipSpeed(clip),
          },
        }),
        ...preview,
        signature: hashJson([
          { ...clip, trackId: undefined },
          clip.assetId && definition.assets?.[clip.assetId],
          track.volume,
          track.muted,
        ]),
      };
    }),
  }));
  const subtitles = timeline.subtitles;
  const subtitleStyle = hashJson(subtitles?.style ?? null);
  const cues = subtitles?.cues ?? [];
  const lanes: LiveItem[][] = [];
  if (cues.length)
    for (const {
      cue,
      lane,
      startFrame,
      endFrame,
    } of nativeKernels().planSubtitleDisplayFrames(
      cues.map(({ start, end }) => ({ start, end })),
      frameRate,
    )) {
      const authored = cues[cue]!;
      (lanes[lane] ??= []).push({
        id: 'subtitle:' + authored.id,
        stable: true,
        kind: 'subtitle',
        label: authored.text,
        start: startFrame,
        end: endFrame,
        signature: hashJson([
          subtitleStyle,
          { ...authored, id: undefined, start: undefined, end: undefined },
        ]),
      });
    }
  for (const [index, items] of lanes.entries()) {
    tracks.push({
      id: 'subtitles:' + index,
      name: index ? 'Subtitles ' + (index + 1) : 'Subtitles',
      kind: 'subtitle',
      stable: true,
      signature: subtitleStyle,
      items,
    });
  }
  const clips = indexById(project.clips);
  const trackById = indexById(tracks);
  for (const authored of timeline.transitions ?? []) {
    const transition = resolveTransition(authored, clips, frameRate);
    trackById.get(transition.trackId)!.items.push({
      id: 'transition:' + transition.id,
      stable: true,
      kind: 'transition',
      label: authored.kind,
      start: transition.startFrame,
      end: transition.endFrame,
      anchor: transition.cutFrame,
      signature: hashJson(authored),
    });
  }
  return {
    name: project.metadata.name,
    frameRate,
    frameCount: frame(timeline.duration),
    width,
    height,
    tracks,
    markers: (timeline.markers ?? []).map(({ id, name, frame }) => ({
      id,
      label: name,
      frame,
    })),
  };
}

// Only for a muted drag proxy. The authoritative revision (including audio,
// exact cuts and every clip ID) still gates all committed frames and playback.
export function scrubPictureKey(
  plan: Awaited<
    ReturnType<import('./video-compiler.js').CompiledVideo['resolveRender']>
  >,
  identity: (path: string) => string | undefined,
) {
  if (
    plan.visualTransitions?.length ||
    plan.visualGroups?.length ||
    !plan.visualClips.length
  )
    return;
  const runs: { start: number; end: number; source: number; key: string }[] =
    [];
  for (const clip of plan.visualClips) {
    if (
      !clip.path ||
      clip.graphic ||
      clip.animation ||
      clip.retiming ||
      clip.freezeFrame
    )
      return;
    const stream = plan.sourceMetadata.get(clip.path)?.video;
    const pinned = identity(clip.path);
    if (!stream || !pinned) return;
    const {
      timelineStartFrame: start,
      sourceStartFrame: source,
      frameCount,
      ...style
    } = clip;
    const key = hashJson([
      pinned,
      stream.index,
      stream.timeBase,
      { ...style, clipId: undefined },
    ]);
    const last = runs.at(-1);
    if (last && start < last.end) return;
    if (
      last &&
      last.end === start &&
      last.key === key &&
      last.source + start - last.start === source
    )
      last.end += frameCount;
    else runs.push({ start, end: start + frameCount, source, key });
  }
  return hashJson([
    plan.frameRate,
    plan.frameCount,
    plan.width,
    plan.height,
    plan.backgroundColor,
    runs,
  ]);
}
