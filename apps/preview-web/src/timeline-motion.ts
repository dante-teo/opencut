import { seconds, type Item, type Timeline, type Version } from './protocol.js';
import {
  cut,
  type Snapshot,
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
import { editTrails, flightDepth, flyIn } from './timeline-trails.js';

export const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

type Placement = {
  id: string;
  label: string;
  kind: string;
  row: number;
  start: number;
  end: number;
  anchor?: number;
};

type Edit = {
  id: string;
  generation: number;
  action: keyof typeof titles;
  label: string;
  before: Placement[];
  after: Placement[];
  entering: string[];
  flight?: number;
  direction?: -1 | 1;
};

function index(timeline: Timeline) {
  const { frameRate } = timeline;
  const place = (start: number) => seconds(start, frameRate);
  const items = new Map<string, Placement>();
  const tracks = new Map<string, Placement>();
  const markers = new Map<string, Placement>();
  timeline.tracks.forEach((track, row) => {
    tracks.set(track.id, {
      id: track.id,
      label: track.name,
      kind: 'track',
      row,
      start: 0,
      end: 0,
    });
    for (const item of track.items) {
      const { start, end, anchor } = item;
      items.set(item.id, {
        id: item.id,
        label: item.label,
        kind: item.kind,
        row,
        start: place(start),
        end: place(end),
        ...(anchor === undefined ? {} : { anchor: place(anchor - start) }),
      });
    }
  });
  for (const { id, label, frame } of timeline.markers) {
    markers.set(id, {
      id,
      label,
      kind: 'marker',
      row: -1,
      start: place(frame),
      end: place(frame),
    });
  }
  return { items, tracks, markers };
}

function editsFor(before: Timeline, { timeline, diff, generation }: Version) {
  const previous = index(before);
  const next = index(timeline);
  const edits: Edit[] = [];
  const grouped = new Set<string>();
  const added = new Set(
    diff.items.filter(({ kind }) => kind === 'added').map(({ id }) => id),
  );
  const ripple = new Set(diff.ripples.flatMap(({ items }) => items));
  function add(
    id: string,
    action: Edit['action'],
    before: Placement[],
    after: Placement[],
    direction?: -1 | 1,
  ) {
    edits.push({
      id,
      generation,
      action,
      before,
      after,
      ...(direction === undefined ? {} : { direction }),
      label:
        (action === 'split' ? before[0] : (after[0] ?? before[0]))?.label ??
        timeline.name,
      entering: after.filter(({ id }) => added.has(id)).map(({ id }) => id),
    });
  }
  for (const { original, left, right } of diff.splits) {
    const source = previous.items.get(original);
    const a = next.items.get(left);
    const b = next.items.get(right);
    if (!source || !a || !b) continue;
    add(original, 'split', [source], [a, b]);
    for (const id of [original, left, right]) grouped.add(id);
  }
  for (const { original, left, right } of diff.joins) {
    const a = previous.items.get(left);
    const b = previous.items.get(right);
    const result = next.items.get(original);
    if (!a || !b || !result) continue;
    add(original, 'joined', [a, b], [result]);
    for (const id of [original, left, right]) grouped.add(id);
  }
  const list = (placement: Placement | undefined) =>
    placement ? [placement] : [];
  for (const { id, kind, direction } of diff.items) {
    if (grouped.has(id)) continue;
    const item = next.items.get(id);
    const action =
      kind === 'added' && item?.kind === 'transition'
        ? 'transition-added'
        : kind === 'moved' && ripple.has(id)
          ? 'ripple'
          : kind === 'resized'
            ? 'trimmed'
            : kind;
    add(id, action, list(previous.items.get(id)), list(item), direction);
  }
  for (const { id, kind } of diff.tracks)
    add(id, kind, list(previous.tracks.get(id)), list(next.tracks.get(id)));
  if (diff.markers) {
    for (const [id, marker] of next.markers) {
      const old = previous.markers.get(id);
      if (!old) add(id, 'added', [], [marker]);
      else if (old.start !== marker.start) add(id, 'moved', [old], [marker]);
      else if (old.label !== marker.label) add(id, 'changed', [old], [marker]);
    }
    for (const [id, marker] of previous.markers)
      if (!next.markers.has(id)) add(id, 'removed', [marker], []);
  }
  if (diff.settings) add('project', 'settings', [], []);
  // Only consecutive clip additions from a single save travel together.
  if (
    diff.items.some(({ kind }) => kind !== 'added') ||
    diff.splits.length ||
    diff.joins.length
  )
    return edits;
  for (let first = 0; first < edits.length;) {
    let end = first;
    while (edits[end]?.action === 'added' && edits[end]!.entering.length) end++;
    if (end - first >= 3)
      for (let i = first; i < end; i++) edits[i]!.flight = i - first;
    first = Math.max(first + 1, end);
  }
  return edits;
}

const titles = {
  resized: 'TRIM',
  added: 'ADD',
  removed: 'REMOVE',
  changed: 'UPDATE',
  moved: 'MOVE',
  trimmed: 'TRIM',
  replaced: 'REPLACE',
  slipped: 'SLIP',
  split: 'SPLIT',
  joined: 'JOIN',
  ripple: 'RIPPLE',
  'transition-added': 'TRANSITION',
  settings: 'PROJECT',
};

function limit(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

type Size = {
  label: number;
  row: number;
  ruler: number;
  clipTop: number;
  clipHeight: number;
  pxPerSecond: number;
};

export function element(className: string, text?: string) {
  const node = document.createElement('div');
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function playEffect(
  stage: HTMLElement,
  bounds: DOMRect,
  edit: Edit,
  before: Snapshot[],
  after: Snapshot[],
  thumbnails: () => HTMLImageElement[],
) {
  const old = before[0];
  const next = after[0];
  if (edit.action === 'removed' && old) remove(stage, bounds, old);
  if (!next) return;
  const { node, rect } = next;
  switch (edit.action) {
    case 'split':
      cut(stage, bounds, node, after[1]!);
      break;
    case 'joined':
      join(stage, bounds, node, old!, before[1]!);
      break;
    case 'added':
      enter(node, rect.width);
      break;
    case 'transition-added':
      revealTransition(stage, bounds, node, rect);
      break;
    case 'replaced':
      if (old) replace(node, old, rect, thumbnails());
      break;
    case 'slipped':
      slip(node, rect.width, edit.direction ?? 1, thumbnails());
      break;
    case 'trimmed':
      if (old) trim(old, next);
      break;
    case 'moved':
    case 'ripple':
      if (old) shift(node, old.rect, rect, edit.action);
      break;
    default:
      highlight(node);
  }
}

export class TimelineMotion {
  private readonly jobs: Edit[] = [];
  private readonly entering = new Map<string, number>();
  private readonly status = element('motion-queue');
  private active = false;

  constructor(
    private layer: HTMLElement,
    private viewport: HTMLElement,
    private size: () => Size,
    private thumbnails: (generation: number, id: string) => HTMLImageElement[],
    private reveal: (id: string) => void,
  ) {
    layer.setAttribute('aria-hidden', 'true');
    layer.append(this.status);
    this.report();
    reducedMotion.addEventListener('change', () => {
      if (reducedMotion.matches)
        for (const animation of this.layer.getAnimations({ subtree: true }))
          animation.cancel();
    });
  }

  hides(item: Item) {
    return this.entering.has(item.id);
  }

  enqueue(before: Timeline, version: Version) {
    if (reducedMotion.matches) return;
    const edits = editsFor(before, version);
    for (const edit of edits)
      for (const id of edit.entering)
        this.entering.set(id, (this.entering.get(id) ?? 0) + 1);
    for (const edit of edits) this.jobs.push(edit);
    if (edits.length)
      this.layer.dataset.queuedGeneration = String(version.generation);
    this.report();
    if (!this.active && this.jobs.length) void this.drain();
  }

  private report() {
    const remaining = this.jobs.length + Number(this.active);
    this.layer.dataset.remaining = String(remaining);
    this.status.hidden = !remaining;
    this.status.textContent =
      remaining + (remaining === 1 ? ' EDIT QUEUED' : ' EDITS QUEUED');
  }

  private async drain() {
    while (this.jobs.length) {
      const edit = this.jobs.shift()!;
      if (!reducedMotion.matches) {
        const { stage, land } = this.stage(edit);
        this.active = true;
        this.report();
        const animations = stage.getAnimations({ subtree: true });
        // A backlog speeds up playback without merging or cutting any effect.
        const rate =
          edit.flight !== undefined
            ? 1
            : this.jobs.length > 30
              ? 2.65
              : this.jobs.length > 10
                ? 1.8
                : 1.25;
        for (const animation of animations) animation.updatePlaybackRate(rate);
        await Promise.allSettled(
          animations.map((animation) => animation.finished),
        );
        stage.remove();
        if (!reducedMotion.matches) land?.(this.layer);
      }
      for (const id of edit.entering) {
        const remaining = (this.entering.get(id) ?? 1) - 1;
        if (remaining) this.entering.set(id, remaining);
        else {
          this.entering.delete(id);
          this.reveal(id);
        }
      }
      this.active = false;
    }
    this.report();
  }

  private stage(edit: Edit) {
    const stage = element('motion-stage');
    stage.dataset.action = edit.action;
    stage.dataset.editId = edit.id;
    stage.dataset.generation = String(edit.generation);
    this.layer.append(stage);
    const bounds = stage.getBoundingClientRect();
    const viewport = this.viewport.getBoundingClientRect();
    const { label, row, ruler, clipTop, clipHeight, pxPerSecond } = this.size();
    const left = Math.min(label + 4, bounds.width * 0.32);
    const right = bounds.width - 8;
    const top = Math.max(0, viewport.top - bounds.top + ruler);
    const bottom = viewport.bottom - bounds.top - clipHeight - 4;
    const origin = label - this.viewport.scrollLeft;
    const firstRow = top + clipTop - this.viewport.scrollTop;
    const edges = ['trimmed', 'split', 'joined'].includes(edit.action);
    const geometry = ({ kind, start, end, row: index }: Placement) => {
      const y = limit(firstRow + index * row, top, bottom);
      if (kind === 'track') return { x: left, y, width: 116 };
      const startX = origin + start * pxPerSecond;
      if (edges) {
        const x = limit(startX, left, right - 1);
        const endX = limit(origin + end * pxPerSecond, x + 1, right);
        return { x, y, width: endX - x };
      }
      const width = limit(
        (end - start) * pxPerSecond,
        25,
        Math.min(280, bounds.width * 0.46),
      );
      return { x: limit(startX, left, right - width), y, width };
    };
    if (edit.flight !== undefined) {
      stage.append(element('motion-caption visually-hidden', edit.label));
      const arrivals = [];
      for (let i = 0; i < flightDepth; i++) {
        const next = i === 0 ? edit : this.jobs[i - 1];
        if (
          next?.generation !== edit.generation ||
          next.flight !== edit.flight + i
        )
          break;
        const item = next.after[0]!;
        arrivals.push({ ...item, ...geometry(item) });
      }
      return {
        stage,
        land: flyIn(stage, bounds, clipHeight, edit.flight, arrivals),
      };
    }
    const proxy = (placement: Placement): Snapshot => {
      const { x, y, width } = geometry(placement);
      const node = element('clip motion-proxy');
      const caption = element('clip-label', placement.label);
      node.append(caption);
      node.dataset.motionItem = placement.id;
      node.dataset.kind = placement.kind;
      if (placement.kind === 'audio') node.classList.add('audio-clip');
      if (placement.anchor !== undefined)
        node.dataset.anchor = String(
          Math.min(width, placement.anchor * pxPerSecond),
        );
      Object.assign(node.style, {
        left: x + 'px',
        top: y + 'px',
        width: width + 'px',
      });
      const rect = new DOMRect(
        bounds.left + x,
        bounds.top + y,
        width,
        placement.kind === 'transition' ? 9 : clipHeight,
      );
      return { node, rect, start: placement.start, end: placement.end };
    };
    // Outgoing proxies stay detached until a join or removal needs them.
    const before = edit.before.map(proxy);
    const after = edit.after.map(proxy);
    for (const { node } of after) stage.append(node);
    playEffect(stage, bounds, edit, before, after, () =>
      this.thumbnails(edit.generation, edit.id),
    );
    const card = element('motion-card');
    card.append(
      element('motion-word', titles[edit.action]),
      element('motion-caption', edit.label),
    );
    stage.append(card);
    editTrails(stage, bounds, edit.action, before, after, card);
    return { stage };
  }
}
