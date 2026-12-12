import { indexById } from '@opencut/shared';
import { z } from 'zod';
import { audioSourceDuration, videoSourceDuration } from '@opencut/media';
import type { MediaMetadata } from '@opencut/media';
import { nativeKernels } from '@opencut/media/native-kernels';
import { audioEffectsSchema } from './audio.js';
import { clipTimelineEnd, exceedsSourceDuration } from './clip-timing.js';
import { entityIdSchema, type Project } from './project.js';
import { subtitleCueInputSchema } from './subtitles.js';
import {
  addTimes,
  compareTimes,
  frameTime,
  subtractTimes,
  timeSchema,
} from './time.js';
import type { FrameRate, RationalTime } from './time.js';
import { resolveTransition } from './transitions.js';
import type { CompiledVideo } from './video-compiler.js';
import {
  parseVideoDefinition,
  VideoDefinitionError,
} from './video-definition.js';
import { inspectVideoLayout, VideoLayoutError } from './video-layout.js';
import {
  compileRevisionDefinition,
  prepareRevisionOutput,
} from './video-revision-output.js';

const frame = z.int().nonnegative();
const dialogueSource = z.strictObject({
  track: entityIdSchema,
  asset: entityIdSchema,
  sourceIn: z.union([frame, timeSchema]).default(0),
});
const operation = z.discriminatedUnion('operation', [
  z.strictObject({
    operation: z.literal('audio-effects'),
    id: entityIdSchema,
    effects: audioEffectsSchema,
  }),
  z.strictObject({
    operation: z.literal('bus-effects'),
    id: entityIdSchema,
    effects: audioEffectsSchema.min(1),
  }),
  z.strictObject({
    operation: z.literal('insert-dialogue'),
    id: entityIdSchema,
    at: frame,
    duration: z.int().positive(),
    picture: dialogueSource,
    audio: dialogueSource.extend({ id: entityIdSchema }),
    caption: z.strictObject({
      id: entityIdSchema,
      text: subtitleCueInputSchema.shape.text,
      start: frame.optional(),
      end: frame.optional(),
    }),
  }),
  z.strictObject({
    operation: z.literal('caption'),
    id: entityIdSchema,
    text: subtitleCueInputSchema.shape.text.optional(),
    start: frame.optional(),
    end: frame.optional(),
  }),
  z.strictObject({
    operation: z.literal('graphic'),
    id: entityIdSchema,
    at: frame,
  }),
  z.strictObject({
    operation: z.literal('replace-source'),
    id: entityIdSchema,
    asset: entityIdSchema,
    sourceIn: z.union([frame, timeSchema]),
    audio: z.enum(['replace', 'mute']).optional(),
  }),
  z.strictObject({
    operation: z.literal('trim'),
    id: entityIdSchema,
    sourceIn: frame.optional(),
    sourceOut: frame.optional(),
    placement: z.enum(['keep', 'ripple']),
  }),
]);
export const timelinePatchSchema = z.strictObject({
  operations: z.array(operation).min(1).max(100),
});
type Patch = z.infer<typeof timelinePatchSchema>;
type Definition = ReturnType<typeof parseVideoDefinition>;
type RenderPlan = Awaited<ReturnType<CompiledVideo['resolveRender']>>;
type Range = { startFrame: number; endFrame: number };
type Item = Range & {
  id: string;
  kind: 'clip' | 'caption' | 'transition' | 'audio';
  trackId?: string;
};

function projectFrame(
  time: RationalTime,
  rate: FrameRate,
  rounding: 'ceil' | 'floor' | 'exact' = 'ceil',
) {
  const n = BigInt(time.numerator) * BigInt(rate.numerator);
  const d = BigInt(time.denominator) * BigInt(rate.denominator);
  if (rounding === 'exact' && n % d)
    throw new VideoDefinitionError(
      'Ripple requires the edited clip end to stay on a project frame.',
    );
  return frame.parse(Number((n + (rounding === 'ceil' ? d - 1n : 0n)) / d));
}

function frameRange(
  start: RationalTime,
  end: RationalTime,
  rate: FrameRate,
): Range {
  return {
    startFrame: projectFrame(start, rate),
    endFrame: projectFrame(end, rate),
  };
}

function describe(project: Project, plan: RenderPlan) {
  const { frameRate } = project.settings;
  const clips = indexById(project.clips);
  const items: Item[] = project.clips.map((clip) => ({
    id: clip.id,
    kind: 'clip',
    trackId: clip.trackId,
    ...frameRange(clip.timelineStart, clipTimelineEnd(clip), frameRate),
  }));
  for (const { id, start, end } of project.subtitles?.cues ?? [])
    items.push({ id, kind: 'caption', ...frameRange(start, end, frameRate) });
  for (const transition of project.transitions ?? []) {
    const { id, startFrame, endFrame, trackId } = resolveTransition(
      transition,
      clips,
      frameRate,
    );
    items.push({ id, kind: 'transition', trackId, startFrame, endFrame });
  }
  for (const {
    clipId,
    trackId,
    timelineStartFrame,
    frameCount,
    path,
    muted,
    volume,
  } of plan.audioClips)
    if (!muted && volume && plan.sourceMetadata.get(path)?.audio)
      items.push({
        id: clipId,
        kind: 'audio',
        ...(trackId && { trackId }),
        startFrame: timelineStartFrame,
        endFrame: timelineStartFrame + frameCount,
      });
  return items;
}

function inspectInsertLane(items: Item[], insert: Range, duration: number) {
  const { startFrame, endFrame } = insert;
  let from = 0;
  let to = duration;
  for (const item of items) {
    if (item.endFrame <= startFrame) from = Math.max(from, item.endFrame);
    if (item.startFrame >= endFrame) to = Math.min(to, item.startFrame);
  }
  const gaps: Range[] = [];
  const overlaps: (Range & { ids: string[] })[] = [];
  for (const {
    startFrame: start,
    endFrame: end,
    active,
  } of nativeKernels().picturePartitions(items, from, to)) {
    if (active.length === 0) gaps.push({ startFrame: start, endFrame: end });
    else if (active.length > 1 && start < endFrame && startFrame < end)
      overlaps.push({
        startFrame: Math.max(startFrame, start),
        endFrame: Math.min(endFrame, end),
        ids: active.map((index) => items[index]!.id),
      });
  }
  return { gaps, overlaps };
}

function bindIds(definition: Definition, project: Project) {
  let index = 0;
  const authored = new Map<
    string,
    Definition['tracks'][number]['clips'][number]
  >();
  for (const [trackIndex, track] of definition.tracks.entries()) {
    track.id ??= project.tracks[trackIndex]!.id;
    for (const item of track.clips) {
      const clip = project.clips[index++]!;
      item.id ??= clip.id;
      if (authored.has(item.id))
        throw new VideoDefinitionError(`Clip ID '${item.id}' is ambiguous.`);
      authored.set(item.id, item);
    }
  }
  return authored;
}

function relocate(time: RationalTime, delta: number, rate: FrameRate) {
  const offset = frameTime(Math.abs(delta), rate);
  return delta < 0 ? subtractTimes(time, offset) : addTimes(time, offset);
}

type Step = z.infer<typeof operation> & {
  before: Range;
  after: Range;
  wordTimingsCleared?: boolean;
  rippleFrames?: number;
  moved?: string[];
  replacement?: {
    previousAsset: string;
    sourceIn: RationalTime;
    sourceOut: RationalTime;
    sourceDuration: RationalTime | null;
    sourceWindow:
      NonNullable<Project['clips'][number]['visual']>['sourceWindow'] | null;
    crop: NonNullable<Project['clips'][number]['visual']>['crop'] | null;
    transitionIds: string[];
    embeddedAudio: 'unchanged' | 'replace' | 'mute';
    linkedAudioClipIds: string[];
  };
  source?: {
    before: Range;
    after: Range;
    availableThroughFrame: number | null;
  };
};

function patchReport(
  original: readonly Item[],
  changed: readonly Item[],
  touched: ReadonlySet<string>,
  steps: Step[],
  rate: FrameRate,
  beforeFrames: number,
  afterFrames: number,
) {
  const itemKey = ({ kind, id }: Pick<Item, 'kind' | 'id'>) => `${kind}:${id}`;
  const originalByKey = new Map(original.map((item) => [itemKey(item), item]));
  const changedByKey = new Map(changed.map((item) => [itemKey(item), item]));
  const insertChecks = steps.flatMap((step) => {
    if (step.operation !== 'insert-dialogue') return [];
    const inserted = changedByKey.get(itemKey({ id: step.id, kind: 'clip' }))!;
    const lanes = [
      {
        kind: 'picture',
        items: changed.filter(
          (item) => item.kind === 'clip' && item.trackId === step.picture.track,
        ),
      },
      { kind: 'audio', items: changed.filter((item) => item.kind === 'audio') },
      {
        kind: 'caption',
        items: changed.filter((item) => item.kind === 'caption'),
      },
    ];
    return [
      {
        id: step.id,
        lanes: lanes.map(({ kind, items }) => ({
          kind,
          ...inspectInsertLane(items, inserted, afterFrames),
        })),
      },
    ];
  });
  const updated = changed.flatMap<{
    id: string;
    kind: Item['kind'];
    before: Item | null;
    after: Item | null;
    movementFrames: number | null;
  }>((after) => {
    const before = originalByKey.get(itemKey(after));
    if (
      before &&
      !touched.has(after.id) &&
      before.startFrame === after.startFrame &&
      before.endFrame === after.endFrame
    )
      return [];
    return [
      {
        id: after.id,
        kind: after.kind,
        before: before ?? null,
        after,
        movementFrames: before ? after.startFrame - before.startFrame : null,
      },
    ];
  });
  const removed = original
    .filter(
      (before) => touched.has(before.id) && !changedByKey.has(itemKey(before)),
    )
    .map((before) => ({
      id: before.id,
      kind: before.kind,
      before,
      after: null,
      movementFrames: null,
    }));
  const affected = [...updated, ...removed];
  const affectedKeys = new Set(affected.map(itemKey));
  // Show adjacent boundaries and anything playing through either side of an edit.
  const neighbors = original.filter(
    (item) =>
      !affectedKeys.has(itemKey(item)) &&
      steps.some(
        ({ before, after }) =>
          item.startFrame <= Math.max(before.endFrame, after.endFrame) &&
          item.endFrame >= Math.min(before.startFrame, after.startFrame),
      ),
  );
  // Bus tails and automatic mastering can propagate far beyond the edited clip.
  const changesMix = steps.some(
    ({ operation }) =>
      operation === 'audio-effects' || operation === 'bus-effects',
  );
  const changedFrames = changesMix
    ? [{ startFrame: 0, endFrame: Math.max(beforeFrames, afterFrames) }]
    : affected
        .flatMap(({ before, after }) => [before, after])
        .filter((range) => range !== null);
  return {
    ok: true,
    frameRate: rate,
    operations: steps,
    affected,
    neighbors,
    ...(insertChecks.length > 0 && { insertChecks }),
    duration: {
      before: beforeFrames,
      after: afterFrames,
      deltaFrames: afterFrames - beforeFrames,
    },
    affectedRange: changedFrames.length
      ? {
          startFrame: Math.min(
            ...changedFrames.map(({ startFrame }) => startFrame),
          ),
          endFrame: Math.max(...changedFrames.map(({ endFrame }) => endFrame)),
        }
      : null,
  };
}

export async function patchVideoTimeline(
  video: CompiledVideo,
  input: Patch,
  options: {
    output?: string | undefined;
    signal?: AbortSignal | undefined;
  } = {},
) {
  const { signal } = options;
  const edit = timelinePatchSchema.parse(input);
  const definition = structuredClone(video.definition);
  const { project } = video;
  const { frameRate: rate } = project.settings;
  const authored = bindIds(definition, project);
  const current = new Map(project.clips.map((clip) => [clip.id, { ...clip }]));
  const captions = definition.subtitles?.cues ?? [];
  const plan = await video.resolveRender();
  const original = describe(project, plan);
  const media = new Map<
    string,
    {
      assetId: string | undefined;
      audio: boolean;
      metadata: MediaMetadata | undefined;
    }
  >();
  function bindNewMedia(plan: RenderPlan) {
    // Keep the first binding so later trims can tell whether the clip's source changed.
    for (const { clipId, assetId, path, required } of plan.audioClips)
      if (!media.has(clipId))
        media.set(clipId, {
          assetId,
          audio: required,
          metadata: plan.sourceMetadata.get(path),
        });
  }
  bindNewMedia(plan);
  const touched = new Set<string>();
  function ripple(at: RationalTime, delta: number, except?: string) {
    if (definition.canvas.durationFrames !== undefined)
      definition.canvas.durationFrames += delta;
    const moved: string[] = [];
    for (const clip of current.values()) {
      if (clip.id === except || compareTimes(clip.timelineStart, at) < 0)
        continue;
      clip.timelineStart = relocate(clip.timelineStart, delta, rate);
      authored.get(clip.id)!.at = clip.timelineStart;
      moved.push(clip.id);
    }
    for (const cue of captions) {
      if (compareTimes(cue.start, at) < 0) continue;
      cue.start = relocate(cue.start, delta, rate);
      cue.end = relocate(cue.end, delta, rate);
      moved.push(cue.id);
    }
    return moved;
  }
  let assets = indexById(project.assets);
  const insertedAssets = new Set<string>();
  async function compileRevision() {
    const revision = parseVideoDefinition(definition);
    return {
      revision,
      compiled: await compileRevisionDefinition(video.path, revision, {
        signal,
      }),
    };
  }
  const steps: Step[] = [];
  for (const operation of edit.operations) {
    signal?.throwIfAborted();
    const { id } = operation;
    if (operation.operation === 'bus-effects') {
      let found = false;
      for (const track of definition.tracks) {
        if (!('audioBus' in track) || track.audioBus?.id !== id) continue;
        found = true;
        track.audioBus.effects = operation.effects;
        for (const item of track.clips) touched.add(item.id!);
      }
      if (!found) throw new VideoDefinitionError(`Unknown audio bus '${id}'.`);
      const range = { startFrame: 0, endFrame: video.frameCount };
      steps.push({ ...operation, before: range, after: range });
      continue;
    }
    touched.add(id);
    if (operation.operation === 'insert-dialogue') {
      const { at, duration, audio, picture, caption } = operation;
      const currentDuration =
        definition.canvas.durationFrames ??
        Math.max(
          0,
          ...[...current.values()].map((clip) =>
            projectFrame(clipTimelineEnd(clip), rate),
          ),
          ...captions.map((cue) => projectFrame(cue.end, rate)),
        );
      if (at > currentDuration)
        throw new VideoDefinitionError(
          'Insert dialogue at a frame within or at the end of the timeline.',
        );
      const insertStart = frameTime(at, rate);
      const insertEnd = frame.parse(at + duration);
      const captionStart = caption.start ?? 0;
      const captionEnd = caption.end ?? duration;
      if (captionStart >= captionEnd || captionEnd > duration)
        throw new VideoDefinitionError(
          'The caption must have a nonempty range inside the inserted dialogue.',
        );
      const newIds = [id, audio.id, caption.id];
      if (
        new Set(newIds).size !== newIds.length ||
        newIds.some(
          (id) =>
            current.has(id) ||
            captions.some((cue) => cue.id === id) ||
            (project.transitions ?? []).some(
              (transition) => transition.id === id,
            ),
        )
      )
        throw new VideoDefinitionError(
          'Choose unused IDs for the inserted picture, audio and caption.',
        );
      const pictureTrack = definition.tracks.find(
        (track) => track.id === picture.track && track.type === 'video',
      );
      const audioTrack = definition.tracks.find(
        (track) => track.id === audio.track && track.type === 'audio',
      );
      if (
        !pictureTrack ||
        pictureTrack.type !== 'video' ||
        !audioTrack ||
        audioTrack.type !== 'audio'
      )
        throw new VideoDefinitionError(
          'Choose a video track for the picture and an audio track for the dialogue.',
        );
      const videoAsset = definition.assets?.[picture.asset];
      const audioAsset = definition.assets?.[audio.asset];
      if (
        videoAsset?.kind !== 'video' ||
        videoAsset.freezeFrame ||
        !audioAsset ||
        !['audio', 'video'].includes(audioAsset.kind)
      )
        throw new VideoDefinitionError(
          'Choose a declared timed video asset and an asset with the cleaned audio.',
        );
      const moved = ripple(insertStart, duration);
      insertedAssets.add(picture.asset);
      insertedAssets.add(audio.asset);
      for (const [track, source, clipId, muted] of [
        [pictureTrack, picture, id, true],
        [audioTrack, audio, audio.id, false],
      ] as const) {
        const sourceIn =
          typeof source.sourceIn === 'number'
            ? frameTime(source.sourceIn, rate)
            : source.sourceIn;
        const sourceOut = addTimes(sourceIn, frameTime(duration, rate));
        const item = {
          id: clipId,
          asset: source.asset,
          at: insertStart,
          sourceIn,
          sourceOut,
          muted,
        };
        track.clips.push(item);
        authored.set(clipId, item);
        current.set(clipId, {
          id: clipId,
          assetId: source.asset,
          trackId: source.track,
          timelineStart: insertStart,
          sourceIn,
          sourceOut,
          muted,
        });
      }
      definition.subtitles ??= { style: {}, cues: captions };
      captions.push({
        id: caption.id,
        text: caption.text,
        start: frameTime(at + captionStart, rate),
        end: frameTime(at + captionEnd, rate),
      });
      for (const id of newIds) touched.add(id);
      steps.push({
        ...operation,
        before: { startFrame: at, endFrame: at },
        after: { startFrame: at, endFrame: insertEnd },
        rippleFrames: duration,
        moved,
      });
      continue;
    }
    if (operation.operation === 'caption') {
      if (
        operation.text === undefined &&
        operation.start === undefined &&
        operation.end === undefined
      )
        throw new VideoDefinitionError(
          'A caption edit requires text, start, or end.',
        );
      const matches = captions.filter((cue) => cue.id === id);
      if (matches.length !== 1)
        throw new VideoDefinitionError(`Expected one caption with ID '${id}'.`);
      const cue = matches[0]!;
      const before = frameRange(cue.start, cue.end, rate);
      const wordTimingsCleared =
        operation.text !== undefined &&
        operation.text !== cue.text &&
        !!cue.words?.length;
      if (operation.text !== undefined) cue.text = operation.text;
      if (operation.start !== undefined)
        cue.start = frameTime(operation.start, rate);
      if (operation.end !== undefined) cue.end = frameTime(operation.end, rate);
      if (wordTimingsCleared) delete cue.words;
      steps.push({
        ...operation,
        before,
        after: frameRange(cue.start, cue.end, rate),
        wordTimingsCleared,
      });
      continue;
    }
    const item = authored.get(id);
    const clip = current.get(id);
    if (!item || !clip)
      throw new VideoDefinitionError(`Unknown clip ID '${id}'.`);
    const oldEnd = clipTimelineEnd(clip);
    const before = frameRange(clip.timelineStart, oldEnd, rate);
    const needsNewAsset = [
      clip.assetId,
      operation.operation === 'replace-source' ? operation.asset : undefined,
    ].some((asset) => asset && insertedAssets.has(asset) && !assets.has(asset));
    if (
      needsNewAsset ||
      (clip.assetId && insertedAssets.has(clip.assetId) && !media.has(id))
    ) {
      const { compiled } = await compileRevision();
      assets = indexById(compiled.project.assets);
      bindNewMedia(await compiled.resolveRender());
    }
    const asset =
      clip.assetId === undefined ? undefined : assets.get(clip.assetId);
    if (operation.operation === 'audio-effects') {
      if (!asset?.mediaTypes.includes('audio'))
        throw new VideoDefinitionError(
          `Clip '${id}' requires a source with audio.`,
        );
      item.effects = clip.effects = operation.effects;
      steps.push({ ...operation, before, after: before });
      continue;
    }
    if (operation.operation === 'graphic') {
      if (asset?.metadata?.kind !== 'graphic')
        throw new VideoDefinitionError(
          `Clip '${id}' is not a graphic placement.`,
        );
      item.at = operation.at;
      clip.timelineStart = frameTime(operation.at, rate);
      steps.push({
        ...operation,
        before,
        after: frameRange(clip.timelineStart, clipTimelineEnd(clip), rate),
      });
      continue;
    }
    if (operation.operation === 'replace-source') {
      const track = project.tracks.find(({ id }) => id === clip.trackId);
      if (
        !('asset' in item) ||
        !asset ||
        asset.metadata?.kind !== 'video' ||
        track?.type !== 'video'
      )
        throw new VideoDefinitionError(
          `Clip '${id}' must be a timed picture clip on a video track.`,
        );
      const next = assets.get(operation.asset);
      if (next?.metadata?.kind !== 'video')
        throw new VideoDefinitionError(
          `Replacement asset '${operation.asset}' must be a declared timed video asset. Check the assets in the definition.`,
        );
      const sourceIn =
        typeof operation.sourceIn === 'number'
          ? frameTime(operation.sourceIn, rate)
          : operation.sourceIn;
      const sourceOut = addTimes(
        sourceIn,
        subtractTimes(clip.sourceOut, clip.sourceIn),
      );
      const changesSource =
        asset.id !== next.id || compareTimes(clip.sourceIn, sourceIn) !== 0;
      const audible =
        !clip.muted &&
        !track.muted &&
        (clip.volume ?? 1) > 0 &&
        (track.volume ?? 1) > 0 &&
        (!project.musicComparison?.candidates.some(
          ({ trackId }) => trackId === track.id,
        ) ||
          project.musicComparison.selected === track.id);
      const changesEmbedded =
        changesSource &&
        audible &&
        (asset.metadata.hasAudio || next.metadata.hasAudio);
      if (changesEmbedded && !operation.audio)
        throw new VideoDefinitionError(
          `Replacing '${id}' can change its embedded audio. Set audio to 'replace' or 'mute'.`,
        );
      if (
        operation.audio === 'replace' &&
        changesEmbedded &&
        !next.metadata.hasAudio
      )
        throw new VideoDefinitionError(
          `Replacement asset '${next.id}' has no audio stream. Set audio to 'mute'.`,
        );
      const transitionIds = (project.transitions ?? [])
        .filter((transition) => {
          const resolved = resolveTransition(transition, current, rate);
          return resolved.layers.some(({ clip }) => clip.id === id);
        })
        .map(({ id }) => id);
      for (const transition of transitionIds) touched.add(transition);
      const linkedAudioClipIds = [...current.values()]
        .filter(
          (other) =>
            other.assetId === asset.id &&
            project.tracks.some(
              ({ id, type }) => id === other.trackId && type === 'audio',
            ) &&
            compareTimes(other.timelineStart, oldEnd) < 0 &&
            compareTimes(clip.timelineStart, clipTimelineEnd(other)) < 0,
        )
        .map(({ id }) => id);

      item.asset = clip.assetId = next.id;
      item.sourceIn = clip.sourceIn = sourceIn;
      item.sourceOut = clip.sourceOut = sourceOut;
      if (operation.audio === 'mute') item.muted = clip.muted = true;
      steps.push({
        ...operation,
        before,
        after: before,
        replacement: {
          previousAsset: asset.id,
          sourceIn,
          sourceOut,
          sourceDuration: next.metadata.videoDuration ?? next.duration ?? null,
          sourceWindow: clip.visual?.sourceWindow ?? null,
          crop: clip.visual?.crop ?? null,
          transitionIds,
          embeddedAudio: operation.audio ?? 'unchanged',
          linkedAudioClipIds,
        },
      });
      continue;
    }
    if (operation.sourceIn === undefined && operation.sourceOut === undefined)
      throw new VideoDefinitionError(
        `Trim '${id}' requires sourceIn or sourceOut.`,
      );
    if (asset?.metadata?.kind !== 'video' && asset?.metadata?.kind !== 'audio')
      throw new VideoDefinitionError(
        `Trim '${id}' requires timed audio or video footage.`,
      );
    const originalSource = frameRange(clip.sourceIn, clip.sourceOut, rate);
    if (operation.sourceIn !== undefined)
      clip.sourceIn = frameTime(operation.sourceIn, rate);
    if (operation.sourceOut !== undefined)
      clip.sourceOut = frameTime(operation.sourceOut, rate);
    if (compareTimes(clip.sourceIn, clip.sourceOut) >= 0)
      throw new VideoDefinitionError(
        `Trim '${id}' must leave a nonempty source range.`,
      );
    const bound = media.get(id);
    const videoDuration = asset.metadata.videoDuration;
    const duration =
      bound && bound.assetId !== clip.assetId
        ? videoDuration
          ? videoDuration.numerator / videoDuration.denominator
          : asset.metadata.durationSeconds
        : bound?.metadata &&
          (bound.audio
            ? audioSourceDuration(bound.metadata)
            : videoSourceDuration(bound.metadata));

    const sourceLimit =
      duration && duration > 0
        ? projectFrame(
            {
              numerator: Math.round(duration * 1_000_000) + 1,
              denominator: 1_000_000,
            },
            rate,
            'floor',
          )
        : null;
    if (
      !clip.detachedAudio &&
      (!duration || exceedsSourceDuration(clip.sourceOut, duration))
    )
      throw new VideoDefinitionError(
        sourceLimit === null
          ? `Cannot determine source availability for '${id}'.`
          : `Insufficient source footage for '${id}'. Last whole project-frame boundary is ${sourceLimit}.`,
      );
    item.sourceIn = operation.sourceIn ?? item.sourceIn;
    item.sourceOut = operation.sourceOut ?? item.sourceOut;
    const nextEnd = clipTimelineEnd(clip);
    const after = frameRange(clip.timelineStart, nextEnd, rate);
    let rippleFrames = 0;
    let moved: string[] = [];
    if (
      operation.placement === 'ripple' &&
      compareTimes(oldEnd, nextEnd) !== 0
    ) {
      rippleFrames =
        projectFrame(nextEnd, rate, 'exact') -
        projectFrame(oldEnd, rate, 'exact');
      moved = ripple(oldEnd, rippleFrames, id);
    }
    steps.push({
      ...operation,
      before,
      after,
      source: {
        before: originalSource,
        after: frameRange(clip.sourceIn, clip.sourceOut, rate),
        availableThroughFrame: sourceLimit,
      },
      rippleFrames,
      moved,
    });
  }
  const { revision, compiled } = await compileRevision();
  if (compiled.layoutAssertions?.length) {
    const layout = await inspectVideoLayout(compiled, { signal });
    if (!layout.ok) throw new VideoLayoutError(layout);
  }
  const changed = describe(compiled.project, await compiled.resolveRender());
  const report = patchReport(
    original,
    changed,
    touched,
    steps,
    rate,
    video.frameCount,
    compiled.frameCount,
  );
  if (!options.output) return report;
  const publish = await prepareRevisionOutput(video.path, options.output);
  return { ...report, path: await publish(revision, signal) };
}
