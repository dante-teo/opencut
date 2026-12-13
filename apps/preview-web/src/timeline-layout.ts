import type { Item, Track, Version } from './protocol.js';

type Entry = { item: Item; order: number; maxEnd: number };

class TimelineItems {
  private readonly entries: Entry[];

  constructor(items: readonly Item[]) {
    this.entries = items
      .map((item, order) => ({ item, order, maxEnd: item.end }))
      .sort((a, b) => a.item.start - b.item.start);
    const index = (first: number, end: number): number => {
      if (first >= end) return -Infinity;
      const middle = (first + end) >>> 1;
      const entry = this.entries[middle]!;
      entry.maxEnd = Math.max(
        entry.maxEnd,
        index(first, middle),
        index(middle + 1, end),
      );
      return entry.maxEnd;
    };
    index(0, this.entries.length);
  }

  visible(start: number, end: number) {
    const found: Entry[] = [];
    const visit = (first: number, last: number) => {
      if (first >= last) return;
      const middle = (first + last) >>> 1;
      const entry = this.entries[middle]!;
      if (entry.maxEnd < start) return;
      visit(first, middle);
      if (entry.item.start <= end) {
        if (entry.item.end >= start) found.push(entry);
        visit(middle + 1, last);
      }
    };
    visit(0, this.entries.length);
    return found.sort((a, b) => a.order - b.order).map(({ item }) => item);
  }
}

export type { TimelineItems };
const indexes = new WeakMap<readonly Item[], TimelineItems>();

function timelineItems(items: readonly Item[]) {
  let index = indexes.get(items);
  if (!index) {
    index = new TimelineItems(items);
    indexes.set(items, index);
  }
  return index;
}

type Row = {
  track: Track;
  items?: TimelineItems;
  ghosts?: TimelineItems;
};

export function layoutTimeline(
  shown: Version | null,
  candidate: Version | null,
) {
  const model = shown?.timeline ?? candidate?.timeline;
  if (!model) return null;
  const pending =
    shown && candidate?.generation !== shown.generation ? candidate : null;
  const comparison =
    pending?.baseGeneration === shown?.generation ? pending : null;
  const changes = new Map(
    comparison?.diff.items.map(({ id, kind }) => [id, kind]),
  );
  const changedTracks = new Set(comparison?.diff.tracks.map(({ id }) => id));
  const rows = new Map<string, Row>(
    model.tracks.map((track) => [
      track.id,
      { track, items: timelineItems(track.items) },
    ]),
  );
  for (const track of comparison?.timeline.tracks ?? []) {
    const row = rows.get(track.id) ?? { track };
    row.ghosts = new TimelineItems(
      track.items.filter(({ id }) => changes.has(id)),
    );
    rows.set(track.id, row);
  }
  return {
    model,
    pending,
    comparison,
    changes,
    changedTracks,
    rows: [...rows.values()],
  };
}

type Timeline = Version['timeline'];
type Marker = Timeline['markers'][number];
const markerIndexes = new WeakMap<Marker[], Marker[]>();
const boundaries = new WeakMap<Timeline, number[]>();

function lowerBound<T>(
  values: T[],
  frame: number,
  position: (value: T) => number,
) {
  let left = 0;
  let right = values.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (position(values[mid]!) < frame) left = mid + 1;
    else right = mid;
  }
  return left;
}

export function visibleMarkers(markers: Marker[], first: number, last: number) {
  let sorted = markerIndexes.get(markers);
  if (!sorted) {
    sorted = markers.toSorted((a, b) => a.frame - b.frame);
    markerIndexes.set(markers, sorted);
  }
  const start = lowerBound(sorted, first, (marker) => marker.frame);
  let end = start;
  while (end < sorted.length && sorted[end]!.frame <= last) end++;
  return sorted.slice(start, end);
}

export function adjacentBoundary(
  model: Timeline,
  frame: number,
  direction: -1 | 1,
) {
  let frames = boundaries.get(model);
  if (!frames) {
    const points = new Set([0, Math.max(0, model.frameCount - 1)]);
    for (const { items } of model.tracks) {
      for (const { start, end, anchor } of items) {
        points.add(start);
        points.add(end);
        if (anchor !== undefined) points.add(anchor);
      }
    }
    for (const marker of model.markers) points.add(marker.frame);
    frames = Array.from(points)
      .filter((point) => point >= 0 && point < model.frameCount)
      .sort((a, b) => a - b);
    boundaries.set(model, frames);
  }
  const index = lowerBound(
    frames,
    frame + (direction === 1 ? 1 : 0),
    (value) => value,
  );
  return frames[direction === 1 ? index : index - 1] ?? frame;
}

// Cycle through the displayed frame in track order, including virtualized rows.
export function adjacentSelection(
  version: Version,
  frame: number,
  selection: string | undefined,
  direction: -1 | 1,
) {
  const { items } = frameContext(version, frame);
  if (!items.length) return undefined;
  const current = items.findIndex(({ id }) => id === selection);
  if (current < 0) return items[direction === 1 ? 0 : items.length - 1]!.id;
  const index = (current + direction + items.length) % items.length;
  return items[index]!.id;
}

// Include offscreen tracks, but never pending ghosts, labels or media URLs.
export function frameContext(version: Version, frame: number) {
  const { timeline, revision, generation } = version;
  const items = timeline.tracks.flatMap((track) =>
    timelineItems(track.items)
      .visible(frame, frame)
      .filter((item) => frame < item.end)
      .map(({ id, kind, stable, start, end }) => ({
        track: track.id,
        trackStable: track.stable,
        id,
        kind,
        stable,
        start,
        end,
      })),
  );
  return {
    revision,
    generation,
    frame,
    frameRate: timeline.frameRate,
    items,
    markers: visibleMarkers(timeline.markers, frame, frame).map(
      (marker) => marker.id,
    ),
  };
}
