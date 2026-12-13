import { seconds, type Item, type Timeline, type Version } from './protocol.js';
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
  action: string;
  label: string;
  before: Placement[];
  after: Placement[];
  entering: string[];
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
  return edits;
}

const titles: Record<string, string> = {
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
  edit: Edit,
  before: Snapshot[],
  after: Snapshot[],
  thumbnails: () => HTMLImageElement[],
) {
  const bounds = stage.getBoundingClientRect();
  const old = before[0];
  const next = after[0];
  if (edit.action === 'removed' && old)
    remove(stage, bounds, old, bounds.left, bounds.right);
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
      if (old) trim(node, old.rect, rect);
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
  private active: HTMLElement | undefined;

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
        for (const animation of this.active?.getAnimations({ subtree: true }) ??
          [])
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
    const remaining = this.jobs.length + Number(Boolean(this.active));
    this.layer.dataset.remaining = String(remaining);
    this.status.hidden = !remaining;
    this.status.textContent =
      remaining + (remaining === 1 ? ' EDIT QUEUED' : ' EDITS QUEUED');
  }

  private async drain() {
    while (this.jobs.length) {
      const edit = this.jobs.shift()!;
      if (!reducedMotion.matches) {
        const stage = this.stage(edit);
        this.active = stage;
        this.report();
        const animations = stage.getAnimations({ subtree: true });
        // A backlog speeds up playback without merging or cutting any effect.
        const rate =
          this.jobs.length > 30 ? 2.65 : this.jobs.length > 10 ? 1.8 : 1.25;
        for (const animation of animations) animation.updatePlaybackRate(rate);
        await Promise.allSettled(
          animations.map((animation) => animation.finished),
        );
        stage.remove();
      }
      for (const id of edit.entering) {
        const remaining = (this.entering.get(id) ?? 1) - 1;
        if (remaining) this.entering.set(id, remaining);
        else {
          this.entering.delete(id);
          this.reveal(id);
        }
      }
      this.active = undefined;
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
    const limit = (value: number, min: number, max: number) =>
      Math.max(min, Math.min(max, value));
    const left = Math.min(label + 4, bounds.width * 0.32);
    const top = Math.max(0, viewport.top - bounds.top + ruler);
    const bottom = viewport.bottom - bounds.top - clipHeight - 4;
    const geometry = (placement: Placement) => {
      const { kind, start, end } = placement;
      const timeX = label + start * pxPerSecond - this.viewport.scrollLeft;
      const width = limit(
        (end - start) * pxPerSecond,
        25,
        Math.min(280, bounds.width * 0.46),
      );
      const x =
        kind === 'track' ? left : limit(timeX, left, bounds.width - width - 8);
      const y = limit(
        top + placement.row * row + clipTop - this.viewport.scrollTop,
        top,
        bottom,
      );
      return { x, y, width: kind === 'track' ? 116 : width };
    };
    const proxy = (placement: Placement, visible: boolean): Snapshot => {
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
      if (visible) stage.append(node);
      const rect = new DOMRect(
        bounds.left + x,
        bounds.top + y,
        width,
        placement.kind === 'transition' ? 9 : clipHeight,
      );
      return { node, rect };
    };
    const before = edit.before.map((placement) => proxy(placement, false));
    const after = edit.after.map((placement) => proxy(placement, true));
    const focus =
      edit.action === 'split'
        ? edit.after[1]
        : (edit.after[0] ?? edit.before[0]);
    const target = focus
      ? geometry(focus)
      : { x: bounds.width / 2 - 32, y: top, width: 64 };
    const impactX = target.x + target.width / 2;
    const impactY = target.y + clipHeight / 2;
    const originX =
      impactX < bounds.width * 0.46 && bounds.width > 650
        ? Math.min(bounds.width * 0.69, bounds.width - 302)
        : 30;
    const originY = Math.max(25, top - 135);
    const word = element('motion-word', titles[edit.action]);
    const card = element('motion-card');
    const echo = element('motion-echo', titles[edit.action]);
    card.append(word, element('motion-caption', edit.label));
    const sweep = element('motion-sweep');
    const flare = element('motion-flare');
    Object.assign(card.style, {
      left: originX + 'px',
      top: originY - 20 + 'px',
    });
    const beam = element('motion-beam');
    const dx = impactX - originX;
    const dy = impactY - originY;
    Object.assign(beam.style, {
      left: originX + 'px',
      top: originY + 'px',
      width: Math.hypot(dx, dy) + 'px',
      rotate: Math.atan2(dy, dx) + 'rad',
    });
    const impact = element('motion-impact');
    Object.assign(impact.style, { left: impactX + 'px', top: impactY + 'px' });
    Object.assign(echo.style, {
      left: originX - 45 + 'px',
      top: originY - 84 + 'px',
    });
    Object.assign(flare.style, { left: impactX + 'px', top: impactY + 'px' });
    stage.append(echo, sweep, beam, flare, impact, card);
    echo.animate(
      [
        {
          transform: 'translateX(-110px) scale(.36) skewX(-32deg)',
          opacity: 0,
        },
        {
          transform: 'translateX(18px) scale(1.12) skewX(-12deg)',
          opacity: 0.66,
          offset: 0.4,
        },
        { transform: 'translateX(55px) scale(1.32) skewX(-22deg)', opacity: 0 },
      ],
      { duration: 570, easing: 'ease-out' },
    );
    sweep.animate(
      [
        { transform: 'translateX(-125%) skewX(-24deg)', opacity: 0 },
        {
          transform: 'translateX(-20%) skewX(-24deg)',
          opacity: 0.44,
          offset: 0.46,
        },
        { transform: 'translateX(145%) skewX(-24deg)', opacity: 0 },
      ],
      { duration: 670, easing: 'ease-out' },
    );
    flare.animate(
      [
        { transform: 'translate(-50%, -50%) scale(.05, .12)', opacity: 0 },
        {
          transform: 'translate(-50%, -50%) scale(1.07, .7)',
          opacity: 0.86,
          offset: 0.22,
        },
        { transform: 'translate(-50%, -50%) scale(1.8, 1.2)', opacity: 0 },
      ],
      { duration: 600, delay: 112, fill: 'backwards', easing: 'ease-out' },
    );
    playEffect(stage, edit, before, after, () =>
      this.thumbnails(edit.generation, edit.id),
    );
    card.animate(
      [
        {
          transform: 'translate(-178px, 108px) scale(.12) skewX(29deg)',
          opacity: 0,
        },
        {
          transform: 'translate(16px, -12px) scale(1.25) skewX(-8deg)',
          opacity: 1,
          offset: 0.25,
        },
        { transform: 'translate(0) scale(1)', opacity: 1, offset: 0.43 },
        { transform: 'translate(0) scale(1)', opacity: 1, offset: 0.77 },
        {
          transform: 'translate(28px, -34px) scale(.87) skewX(-11deg)',
          opacity: 0,
        },
      ],
      { duration: 800, easing: 'cubic-bezier(.16,.78,.3,1)' },
    );
    beam.animate(
      [
        { transform: 'scaleX(0) scaleY(.4)', opacity: 0 },
        { transform: 'scaleX(1) scaleY(1.8)', opacity: 0.92, offset: 0.28 },
        { transform: 'scaleX(1) scaleY(.1)', opacity: 0 },
      ],
      { duration: 520, delay: 70, fill: 'backwards' },
    );
    impact.animate(
      [
        { transform: 'translate(-50%, -50%) scale(.12)', opacity: 0 },
        {
          transform: 'translate(-50%, -50%) scale(.55)',
          opacity: 0.85,
          offset: 0.17,
        },
        { transform: 'translate(-50%, -50%) scale(1.8)', opacity: 0 },
      ],
      { duration: 620, delay: 155, fill: 'backwards', easing: 'ease-out' },
    );
    for (let i = 0; i < 12; i++) {
      const angle = (i * Math.PI) / 6;
      const distance = 52 + (i % 4) * 20;
      const ray = element('motion-ray');
      Object.assign(ray.style, { left: impactX + 'px', top: impactY + 'px' });
      stage.append(ray);
      ray.animate(
        [
          { transform: 'rotate(' + angle + 'rad) scaleX(.15)', opacity: 0 },
          {
            transform:
              'rotate(' +
              angle +
              'rad) translateX(' +
              distance * 0.46 +
              'px) scaleX(1.6)',
            opacity: 1,
            offset: 0.22,
          },
          {
            transform:
              'rotate(' +
              angle +
              'rad) translateX(' +
              distance +
              'px) scaleX(.12)',
            opacity: 0,
          },
        ],
        {
          duration: 490,
          delay: 160 + (i % 3) * 19,
          fill: 'backwards',
          easing: 'ease-out',
        },
      );
    }
    return stage;
  }
}
