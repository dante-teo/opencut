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
