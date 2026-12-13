import { nativeKernels } from './native-kernels.js';
import { useRustPicture } from './picture-backend.js';
import type { VideoTimelineOptions, VisualTimelineClip } from './render.js';

export const maxPictureInputs = 32;

type Transitions = NonNullable<VideoTimelineOptions['visualTransitions']>;
interface Range {
  startFrame: number;
  endFrame: number;
}

function clipRange({
  clipId: id,
  timelineStartFrame: startFrame,
  frameCount,
}: VisualTimelineClip) {
  return { id, startFrame, endFrame: startFrame + frameCount };
}
function transitionRange({ layers }: Transitions[number]) {
  const { startFrame, endFrame } = layers[0]!.ramp;
  return { startFrame, endFrame, members: layers.map(({ clipId }) => clipId) };
}

export function indexPictureInputs(
  clips: readonly VisualTimelineClip[],
  transitions: Transitions,
): (range: Range) => {
  visualClips: VisualTimelineClip[];
  visualTransitions: Transitions;
} {
  if (useRustPicture()) {
    const index = new (nativeKernels().PictureInputIndex)(
      clips.map(clipRange),
      transitions.map(transitionRange),
    );
    return (range) => {
      const selected = index.select(range);
      return {
        visualClips: selected.clips.map((i) => clips[i]!),
        visualTransitions: selected.transitions.map((i) => transitions[i]!),
      };
    };
  }
  return ({ startFrame, endFrame }) => {
    const overlaps = (start: number, end: number) =>
      start < endFrame && startFrame < end;
    const visualTransitions = transitions.filter(({ layers }) =>
      overlaps(layers[0]!.ramp.startFrame, layers[0]!.ramp.endFrame),
    );
    const members = new Set(
      visualTransitions.flatMap(({ layers }) =>
        layers.map(({ clipId }) => clipId),
      ),
    );
    const visualClips = clips.filter(
      ({ clipId, timelineStartFrame, frameCount }) =>
        members.has(clipId) ||
        overlaps(timelineStartFrame, timelineStartFrame + frameCount),
    );
    return { visualClips, visualTransitions };
  };
}

export function boundPictureInputs(
  clips: readonly VisualTimelineClip[],
  transitions: Transitions,
  { startFrame, endFrame }: Range,
) {
  if (useRustPicture()) {
    return nativeKernels().boundPictureInputs(
      [
        ...clips.map(clipRange),
        ...transitions.flatMap(({ layers }) => layers.map(({ ramp }) => ramp)),
      ],
      { startFrame, endFrame },
      maxPictureInputs,
    );
  }
  let inputCount = 0;
  const starts = new Map<number, string[]>();
  const ends = new Map<number, string[]>();
  function include(key: string, from: number, to: number) {
    const start = Math.max(startFrame, from);
    const end = Math.min(endFrame, to);
    if (start >= end) return;
    inputCount++;
    const opening = starts.get(start) ?? [];
    const closing = ends.get(end) ?? [];
    opening.push(key);
    closing.push(key);
    starts.set(start, opening);
    ends.set(end, closing);
  }
  for (const clip of clips)
    include(
      'clip:' + clip.clipId,
      clip.timelineStartFrame,
      clip.timelineStartFrame + clip.frameCount,
    );
  for (const [index, transition] of transitions.entries())
    for (const { clipId, ramp } of transition.layers)
      include(`transition:${index}:${clipId}`, ramp.startFrame, ramp.endFrame);
  if (inputCount <= maxPictureInputs) return [];
  const edges = [
    ...new Set([startFrame, endFrame, ...starts.keys(), ...ends.keys()]),
  ].sort((a, b) => a - b);
  const active = new Set<string>();
  let window = new Set<string>();
  let boundary = startFrame;
  const ranges = [];
  for (const frame of edges) {
    if (frame === endFrame) break;
    for (const key of ends.get(frame) ?? []) active.delete(key);
    // Continuing inputs already belong to this window. Only openings can grow it.
    for (const key of starts.get(frame) ?? []) {
      active.add(key);
      window.add(key);
    }
    // An overlapping stack is split spatially by the compositor. Do not
    // keep adding unrelated inputs to its time window.
    if (frame > boundary && window.size > maxPictureInputs) {
      ranges.push({ startFrame: boundary, endFrame: frame });
      boundary = frame;
      window = new Set(active);
    }
  }
  ranges.push({ startFrame: boundary, endFrame });
  return ranges;
}
