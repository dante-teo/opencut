import { dirname, resolve } from 'node:path';
import { VideoDefinitionError } from './video-definition.js';
import { indexById } from '@opencut/shared';
import { resolveTransition } from './transitions.js';
import { clipAudioShape } from './audio.js';
import { isDeepStrictEqual as equal } from 'node:util';
import { clipTimelineEnd } from './clip-timing.js';
import { timingChange, type FrameInterval } from './timeline-impact.js';
import { compareTimes, type RationalTime } from './time.js';
import {
  compileDeclaredTimeline,
  type CompiledVideo,
} from './video-compiler.js';
import { evaluateVideoInput } from './video-files.js';
import { frameAtOrAfter } from './render-plan.js';
import { listValidatedTimeline } from './timeline-view.js';
export type RevisionSnapshot = Pick<
  CompiledVideo,
  'path' | 'definition' | 'project' | 'frameCount'
>;
export async function readRevisionSnapshot(
  file: string,
  options: { params?: unknown; signal?: AbortSignal } = {},
): Promise<RevisionSnapshot> {
  const { path, definition } = await evaluateVideoInput(file, options);
  const project = await compileDeclaredTimeline({ path, definition }, options);
  const frameCount = frameAtOrAfter(
    listValidatedTimeline(project).duration,
    project.settings.frameRate,
  );
  if (!frameCount)
    throw new VideoDefinitionError('Review requires a nonempty timeline.');
  return { path, definition, project, frameCount };
}

type Group =
  'timing' | 'media' | 'audio' | 'layout' | 'effects' | 'text' | 'delivery';
type Entry = {
  id: string;
  uncertain: boolean;
  range: FrameInterval;
  fields: Partial<Record<Group, unknown>>;
  asset?: string;
  sourceTiming?: unknown;
  constraint?: unknown;
  review?: FrameInterval;
  target?: {
    clip: unknown;
    constraint: unknown;
    track: { id: string | number; type: string };
    asset: unknown;
  };
};
function snapshot(video: RevisionSnapshot) {
  const { definition: d, project, frameCount } = video;
  const rate = project.settings.frameRate;
  const frame = (t: RationalTime) => frameAtOrAfter(t, rate);
  const entries = new Map<string, Entry>();
  const whole = { startFrame: 0, endFrame: frameCount };
  const put = (key: string, item: Entry) => {
    if (entries.has(key))
      throw new VideoDefinitionError(`Ambiguous revision target ${key}`);
    entries.set(key, item);
  };
  put('project', {
    id: 'project',
    range: whole,
    uncertain: false,
    fields: {
      delivery: project.settings,
      audio: {
        processing: d.audioProcessing,
        mix: d.professionalMix,
        music: d.musicComparison,
      },
      layout: d.visualGroups,
      text: { fonts: d.fonts, subtitles: d.subtitles?.style },
    },
  });
  const constraints = indexById(d.timing?.entries ?? []);
  const dependencies = new Map<string, string[]>();
  for (const entry of constraints.values()) {
    const points =
      'marker' in entry ? [entry.marker] : [entry.start, entry.end];
    dependencies.set(entry.id, [
      ...new Set(
        points.flatMap((point) =>
          point && 'anchor' in point && point.anchor !== entry.id
            ? [
                `${point.boundary === 'marker' ? 'marker' : 'clip'}:${point.anchor}`,
              ]
            : [],
        ),
      ),
    ]);
  }
  for (const marker of d.markers ?? [])
    put(`marker:${marker.id}`, {
      id: marker.id,
      uncertain: false,
      range: { startFrame: marker.frame, endFrame: marker.frame + 1 },
      constraint: constraints.get(marker.id),
      fields: { timing: { marker, constraint: constraints.get(marker.id) } },
    });
  const windows = new Map<string, FrameInterval>();
  const clipsById = indexById(project.clips);
  for (const transition of project.transitions ?? []) {
    const { startFrame, endFrame } = resolveTransition(
      transition,
      clipsById,
      rate,
    );
    if (transition.kind === 'cross-dissolve')
      for (const id of [transition.from, transition.to]) {
        const prior = windows.get(id);
        windows.set(id, {
          startFrame: Math.min(startFrame, prior?.startFrame ?? startFrame),
          endFrame: Math.max(endFrame, prior?.endFrame ?? endFrame),
        });
      }
    put(`transition:${transition.id}`, {
      id: transition.id,
      uncertain: false,
      range: { startFrame, endFrame },
      fields: { effects: transition, timing: [startFrame, endFrame] },
    });
  }
  const layers = new Set<string>();
  const binding = (id: string) => {
    const source = d.assets?.[id];
    return {
      asset: id,
      source,
      resolvedPath: source?.path
        ? resolve(dirname(video.path), source.path)
        : null,
    };
  };
  const uses = new Map<string, number>();
  // Declared compilation preserves track/clip traversal, including anonymous clips.
  let index = 0;
  for (const [i, track] of d.tracks.entries()) {
    const { clips, id: trackId, type } = track;
    const mix = Object.fromEntries(
      Object.entries(track).filter(
        ([field]) => !['clips', 'id', 'type', 'name'].includes(field),
      ),
    );
    const lane = trackId ?? `#${i}`;
    const trackKey = JSON.stringify([trackId ?? i, type]);
    if (type !== 'audio' && clips.length) layers.add(trackKey);
    put(`mix:${trackKey}`, {
      id: lane,
      range: whole,
      uncertain: !trackId,
      fields: Object.keys(mix).length ? { audio: mix } : {},
    });
    // Correspond anonymous placements by timeline order, not declaration order.
    const anonymous = clips.flatMap((clip, j) =>
      clip.id ? [] : [{ j, start: project.clips[index + j]!.timelineStart }],
    );
    anonymous.sort((a, b) => compareTimes(a.start, b.start));
    const ordinal = new Map(anonymous.map(({ j }, n) => [j, n]));
    for (const [j, clip] of clips.entries()) {
      const compiled = project.clips[index++]!;
      const { timelineStart, sourceIn, sourceOut, speed } = compiled;
      const { id, visual, keyframes, grade } = clip;
      const asset = 'asset' in clip ? clip.asset : undefined;
      if (asset) uses.set(asset, (uses.get(asset) ?? 0) + 1);
      const text = 'text' in clip ? clip.text : undefined;
      const props = 'props' in clip ? clip.props : undefined;
      const audio = Object.fromEntries(
        Object.entries(clip).filter(
          ([field]) =>
            Object.hasOwn(clipAudioShape, field) || field === 'detachedAudio',
        ),
      );
      const key = id ? `clip:${id}` : `anonymous:${trackKey}:${ordinal.get(j)}`;
      const range = {
        startFrame: frame(timelineStart),
        endFrame: frame(clipTimelineEnd(compiled)),
      };
      const window = id && windows.get(id);
      const constraint = id ? constraints.get(id) : undefined;
      const fields: Entry['fields'] = {
        timing: { timelineStart, sourceIn, sourceOut, speed, constraint },
      };
      if (asset) {
        const source = d.assets?.[asset];
        const samples =
          source && 'mediaFrames' in source ? source.mediaFrames : undefined;
        const mediaFrames = Object.values(samples ?? {}).map(
          ({ asset: id }) => {
            uses.set(id, (uses.get(id) ?? 0) + 1);
            return binding(id);
          },
        );
        fields.media = { ...binding(asset), props, mediaFrames };
      }
      if (text) fields.text = text;
      if (type !== 'audio')
        fields.layout = { track: lane, type, visual, keyframes };
      if (grade) fields.effects = grade;
      if (type === 'audio' || Object.keys(audio).length)
        fields.audio = { track: type === 'audio' ? lane : null, ...audio };
      put(key, {
        id: id ?? key,
        uncertain: !id,
        range,
        fields,
        constraint,
        review: window
          ? {
              startFrame: Math.min(range.startFrame, window.startFrame),
              endFrame: Math.max(range.endFrame, window.endFrame),
            }
          : range,
        sourceTiming: [sourceIn, sourceOut, speed],
        ...(asset && { asset }),
        target: {
          clip,
          constraint: id ? (constraints.get(id) ?? null) : null,
          track: { id: trackId ?? i, type },
          asset: asset ? d.assets?.[asset] : null,
        },
      });
    }
  }
  for (const { id, start, end, ...text } of d.subtitles?.cues ?? [])
    put(`caption:${id}`, {
      id,
      uncertain: false,
      range: { startFrame: frame(start), endFrame: frame(end) },
      fields: { text, timing: [start, end] },
    });
  return { entries, rate, uses, layers, dependencies };
}

function reviewLimit({ frameCount, project }: RevisionSnapshot) {
  const { numerator, denominator } = project.settings.frameRate;
  if (
    numerator < denominator ||
    numerator > 120 * denominator ||
    numerator > 2147483647 ||
    denominator > 2147483647
  )
    return 'Review rendering requires a compatible frame rate between 1 and 120 fps.';
  if (BigInt(frameCount) * BigInt(denominator) > 600n * BigInt(numerator))
    return 'Review rendering supports at most 600 seconds per version. Inspect the semantic ranges instead.';
  return null;
}

/** Authored correspondence is review evidence only, never picture reuse evidence. */
export function compareSemanticRevisions(
  before: RevisionSnapshot,
  after: RevisionSnapshot,
) {
  const a = snapshot(before),
    b = snapshot(after);
  const sameGrid = compareTimes(a.rate, b.rate) === 0;
  // Compare relative stacking of surviving layers, not absolute array indices:
  // inserting a new track must not mark every following track as reordered.
  for (const [current, other] of [
    [a, b],
    [b, a],
  ] as const) {
    const layers = [...current.layers].filter((key) => other.layers.has(key));
    const project = current.entries.get('project')!;
    project.fields.layout = { groups: project.fields.layout, layers };
  }
  const changes = [];
  const patch = [];
  const groups: Group[] = [
    'timing',
    'media',
    'text',
    'layout',
    'effects',
    'audio',
    'delivery',
  ];
  for (const key of new Set([...a.entries.keys(), ...b.entries.keys()])) {
    const left = a.entries.get(key),
      right = b.entries.get(key);
    const item = (right ?? left)!;
    const changed = groups.filter(
      (g) => !equal(left?.fields[g], right?.fields[g]),
    );
    if (!changed.length) continue;
    const timing =
      left && right && sameGrid ? timingChange(left.range, right.range) : null;
    const uncertain = item.uncertain;
    const shift =
      timing?.shiftedOnly &&
      equal(left?.constraint, right?.constraint) &&
      (!key.startsWith('marker:') || !!right?.constraint) &&
      changed.length === 1 &&
      changed[0] === 'timing' &&
      equal(left?.sourceTiming, right?.sourceTiming);
    changes.push({
      key,
      id: item.id,
      match: uncertain ? 'uncertain' : 'stable',
      kind: !left
        ? 'added'
        : !right
          ? 'removed'
          : shift
            ? 'shift-only'
            : 'edited',
      groups: changed,
      differences: Object.fromEntries(
        changed.map((group) => [
          group,
          {
            before: left?.fields[group] ?? null,
            after: right?.fields[group] ?? null,
          },
        ]),
      ),
      timing,
      before: left?.range ?? null,
      after: right?.range ?? null,
      reviewBefore: left?.review ?? left?.range ?? null,
      reviewAfter: right?.review ?? right?.range ?? null,
      beforeAsset: left?.asset ?? null,
      afterAsset: right?.asset ?? null,
    });
    if (
      !uncertain &&
      left?.target &&
      right?.target &&
      sameGrid &&
      dirname(before.path) === dirname(after.path) &&
      equal(left.target.track, right.target.track) &&
      equal(left.target.constraint, right.target.constraint) &&
      !equal(left.target, right.target)
    ) {
      const references = [
        ...new Set(
          [left.asset, right.asset].filter((id): id is string => !!id),
        ),
      ];
      const assets = references.map((id) => ({
        id,
        current: after.definition.assets?.[id] ?? null,
        previous: before.definition.assets?.[id] ?? null,
      }));
      if (
        assets.some(
          ({ id, current, previous }) =>
            id === left.asset &&
            current &&
            !equal(current, previous) &&
            (b.uses.get(id) ?? 0) > (right.asset === id ? 1 : 0),
        )
      )
        continue;
      patch.push({
        id: item.id,
        frameRate: b.rate,
        expected: right.target,
        restore: left.target,
        assets,
      });
    }
  }
  const changedKeys = new Set(changes.map((c) => c.key));
  const direct = changes.filter((change) => change.kind !== 'shift-only');
  return {
    marksUnavailableReason: reviewLimit(before) ?? reviewLimit(after),
    before: { frameRate: a.rate, frameCount: before.frameCount },
    after: { frameRate: b.rate, frameCount: after.frameCount },
    changes: changes.map((change) => {
      if (
        change.kind !== 'shift-only' ||
        !change.timing ||
        !change.before ||
        !change.after
      )
        return change;
      const anchors = b.dependencies.get(change.id);
      if (
        anchors &&
        (change.key.startsWith('marker:') || change.key.startsWith('clip:'))
      )
        return {
          ...change,
          downstreamOf: anchors.filter((key) => changedKeys.has(key)),
        };
      const delta = change.timing.movementFrames;
      const causes = direct.filter((c) => {
        if (c.kind === 'added' && c.after)
          return (
            c.after.endFrame <= change.after!.startFrame &&
            c.after.endFrame - c.after.startFrame === delta
          );
        if (c.kind === 'removed' && c.before)
          return (
            c.before.endFrame <= change.before!.startFrame &&
            c.before.startFrame - c.before.endFrame === delta
          );
        return (
          c.before &&
          c.before.endFrame <= change.before!.startFrame &&
          c.timing?.durationDelta === delta
        );
      });
      return { ...change, possibleDownstreamOf: causes.map((c) => c.key) };
    }),
    patch,
  };
}
