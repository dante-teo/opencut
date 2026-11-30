import type { Diff } from './protocol.js';
import {
  cut,
  enter,
  highlight,
  join,
  remove,
  replace,
  revealTransition,
  shift,
  slip,
  trim,
} from './timeline-effects.js';
import type { Snapshot } from './timeline-effects.js';

type Snapshots = ReadonlyMap<string, Snapshot>;
type TimelineGeometry = {
  items: Snapshots;
  tracks: Snapshots;
  markers: Snapshots;
};
type View = { sheet: HTMLElement; viewport: HTMLElement; labelWidth: number };

export const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function captureNodes(nodes: Iterable<readonly [string, HTMLElement]>) {
  return new Map(
    Array.from(nodes, ([id, node]) => [
      id,
      { node, rect: node.getBoundingClientRect() },
    ]),
  );
}

export function captureTimeline(
  items: ReadonlyMap<string, { node: HTMLElement }>,
  tracks: ReadonlyMap<string, HTMLElement>,
  markers: ReadonlyMap<string, HTMLElement>,
): TimelineGeometry {
  return {
    items: captureNodes(
      Array.from(items, ([id, { node }]) => [id, node] as const),
    ),
    tracks: captureNodes(tracks),
    markers: captureNodes(markers),
  };
}

function rippleDelays(diff: Diff, before: Snapshots, after: Snapshots) {
  const delays = new Map<string, number>();
  if (!diff.ripples.length) return delays;
  const starts = new Map(
    diff.items.map(({ id, before }) => [id, before?.start]),
  );
  for (const { at, items } of diff.ripples) {
    const visible = items.filter((id) => before.has(id) && after.has(id));
    if (!visible.length) continue;
    const first = Math.max(at, starts.get(visible[0]!) ?? at);
    const span = Math.max(1, (starts.get(visible.at(-1)!) ?? first) - first);
    for (const id of visible) {
      const start = starts.get(id);
      if (start !== undefined) delays.set(id, ((start - first) / span) * 240);
    }
  }
  return delays;
}

export function animateRevision(
  { sheet, viewport, labelWidth }: View,
  diff: Diff,
  before: TimelineGeometry,
  after: TimelineGeometry,
  thumbnails: (id: string) => HTMLImageElement[],
) {
  const bounds = sheet.getBoundingClientRect();
  const visible = viewport.getBoundingClientRect();
  const left = visible.left + labelWidth;
  const cutItems = new Set(
    [...diff.splits, ...diff.joins].flatMap(({ original, left, right }) => [
      original,
      left,
      right,
    ]),
  );
  for (const { original, left, right } of diff.splits) {
    const a = after.items.get(left);
    const b = after.items.get(right);
    if (a && b && before.items.has(original)) cut(sheet, bounds, a.node, b);
  }
  for (const { original, left, right } of diff.joins) {
    const a = before.items.get(left);
    const b = before.items.get(right);
    const current = after.items.get(original);
    if (a && b && current) join(sheet, bounds, current.node, a, b);
  }

  const delays = rippleDelays(diff, before.items, after.items);
  for (const { id, kind, direction } of diff.items) {
    if (cutItems.has(id)) continue;
    const old = before.items.get(id);
    const current = after.items.get(id);
    if (kind === 'removed' && old)
      remove(sheet, bounds, old, left, visible.right);
    if (!current) continue;
    const { node, rect } = current;
    switch (kind) {
      case 'added':
        if (node.dataset.kind === 'transition')
          revealTransition(sheet, bounds, node, rect);
        else enter(node, rect.width);
        break;
      case 'replaced':
        if (old) replace(node, old, rect, thumbnails(id));
        break;
      case 'slipped':
        slip(node, rect.width, direction ?? 1, thumbnails(id));
        break;
      case 'resized':
        if (old) trim(node, old.rect, rect);
        break;
      case 'moved': {
        const delay = delays.get(id);
        if (old)
          shift(
            node,
            old.rect,
            rect,
            delay === undefined ? 'moved' : 'ripple',
            delay,
          );
        break;
      }
      case 'changed':
        highlight(node);
        break;
    }
  }

  for (const { id, kind } of diff.tracks) {
    const old = before.tracks.get(id);
    const current = after.tracks.get(id);
    if (kind === 'removed' && old)
      remove(sheet, bounds, old, visible.left, visible.right);
    if (!current) continue;
    const { node, rect } = current;
    if (kind === 'added') enter(node, rect.width);
    else if (kind === 'moved' && old) shift(node, old.rect, rect, kind);
    else if (kind === 'changed') highlight(node);
  }

  if (!diff.markers) return;
  for (const [id, { node, rect }] of after.markers) {
    const old = before.markers.get(id);
    if (!old) enter(node, rect.width);
    else if (old.rect.left !== rect.left) shift(node, old.rect, rect, 'moved');
    else if (old.node.textContent !== node.textContent) highlight(node);
  }
  for (const [id, old] of before.markers)
    if (!after.markers.has(id)) remove(sheet, bounds, old, left, visible.right);
}
