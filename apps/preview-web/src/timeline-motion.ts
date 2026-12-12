import { seconds, type Timeline, type Version } from './protocol.js';
import {
  animateBounds, cut, enter, highlight, join, mountedImage, remove,
  replace, revealTransition, shift, slip, trim,
} from './timeline-effects.js';

export const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

export type RenderedPart = {
  role: 'row' | 'label' | 'item' | 'marker';
  id: string;
  track?: string;
  generation: number;
  comparison: boolean;
  rect: DOMRectReadOnly;
  clip: DOMRectReadOnly;
  anchor?: number;
  image: HTMLElement;
  target: HTMLElement;
};

export function capturePart(
  node: HTMLElement,
  identity: Pick<RenderedPart, 'role' | 'id' | 'track' | 'generation' | 'comparison'>,
  clip: DOMRectReadOnly,
): RenderedPart {
  const rect = DOMRectReadOnly.fromRect(node.getBoundingClientRect());
  const image = node.cloneNode(identity.role !== 'row') as HTMLElement;
  const style = getComputedStyle(node);
  for (const property of ['background-color', 'border-color', 'border-style', 'border-width', 'border-radius', 'color', 'font', 'padding', 'display', 'align-items', 'overflow', 'opacity'])
    image.style.setProperty(property, style.getPropertyValue(property));
  const originals = node.querySelectorAll('canvas');
  image.querySelectorAll('canvas').forEach((canvas, i) => {
    const source = originals[i];
    if (source?.width && source.height) canvas.getContext('2d')?.drawImage(source, 0, 0);
  });
  image.removeAttribute('data-motion-pending');
  image.removeAttribute('id');
  image.querySelectorAll('[id]').forEach((child) => child.removeAttribute('id'));
  const anchor = Number(node.dataset.anchor);
  return {
    ...identity,
    rect,
    clip: DOMRectReadOnly.fromRect(clip),
    image,
    target: node,
    ...(Number.isFinite(anchor) ? { anchor: rect.left + anchor } : {}),
  };
}

export type RenderedTimeline = {
  generation: number;
  comparison: number | undefined;
  parts: RenderedPart[];
};

function intersects(part: RenderedPart) {
  const { rect, clip } = part;
  return rect.width > 0 && rect.height > 0 && clip.width > 0 && clip.height > 0 &&
    rect.left < clip.right && rect.right > clip.left &&
    rect.top < clip.bottom && rect.bottom > clip.top;
}

function partKey({ role, id }: Pick<RenderedPart, 'role' | 'id'>) {
  return JSON.stringify([role, id]);
}

function renderedIndex(snapshot: RenderedTimeline, generation: number, comparison: boolean) {
  const result = new Map<string, RenderedPart>();
  const seen = new Set<string>();
  for (const part of snapshot.parts) {
    if (part.generation !== generation || part.comparison !== comparison) continue;
    const key = partKey(part);
    if (!part.id || seen.has(key)) result.delete(key);
    else result.set(key, part);
    seen.add(key);
  }
  return result;
}

function displaced(a: DOMRectReadOnly, b: DOMRectReadOnly) {
  return a.left !== b.left || a.top !== b.top || a.width !== b.width || a.height !== b.height;
}

type Placement = {
  id: string;
  label: string;
  kind: string;
  row: number;
  track?: string;
  data: string;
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
  const ambiguous = new Set<string>();
  function put(map: Map<string, Placement>, role: RenderedPart['role'], value: Placement) {
    const key = JSON.stringify([role, value.id]);
    if (!value.id || map.has(value.id) || ambiguous.has(key)) {
      ambiguous.add(key);
      map.delete(value.id);
    } else map.set(value.id, value);
  }
  const trackIds = new Set<string>();
  for (const track of timeline.tracks) {
    if (!track.stable || !track.id || trackIds.has(track.id))
      ambiguous.add(JSON.stringify(['row', track.id]));
    trackIds.add(track.id);
  }
  timeline.tracks.forEach((track, row) => {
    const { items: contents, ...metadata } = track;
    put(tracks, 'row', {
      data: JSON.stringify([metadata.name, metadata.kind]),
      id: track.id,
      label: track.name,
      kind: 'track',
      row,
      start: 0,
      end: 0,
    });
    for (const item of contents) {
      const { start, end, anchor } = item;
      if (!item.stable || ambiguous.has(JSON.stringify(['row', track.id])))
        ambiguous.add(JSON.stringify(['item', item.id]));
      put(items, 'item', {
        track: track.id,
        data: JSON.stringify([item.kind, item.label, start, end, anchor, item.hasThumbnails, item.hasWaveform]),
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
    put(markers, 'marker', {
      data: JSON.stringify([label, frame]),
      id,
      label,
      kind: 'marker',
      row: -1,
      start: place(frame),
      end: place(frame),
    });
  }
  return { items, tracks, markers, ambiguous };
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
  const relationships = new Map<string, number>();
  for (const { original, left, right } of [...diff.splits, ...diff.joins]) {
    for (const id of new Set([original, left, right]))
      relationships.set(id, (relationships.get(id) ?? 0) + 1);
  }
  const validRelationship = (original: string, left: string, right: string) =>
    left !== right && [original, left, right].every((id) =>
      relationships.get(id) === 1 &&
      !previous.ambiguous.has(JSON.stringify(['item', id])) &&
      !next.ambiguous.has(JSON.stringify(['item', id])),
    );
  for (const { original, left, right } of diff.splits) {
    if (!validRelationship(original, left, right) ||
        (original !== left && previous.items.has(left)) ||
        (original !== right && previous.items.has(right)) ||
        (original !== left && original !== right && next.items.has(original))) continue;
    const source = previous.items.get(original);
    const a = next.items.get(left);
    const b = next.items.get(right);
    if (!source || !a || !b) continue;
    add(original, 'split', [source], [a, b]);
    for (const id of [original, left, right]) grouped.add(id);
  }
  for (const { original, left, right } of diff.joins) {
    if (!validRelationship(original, left, right) ||
        (original !== left && next.items.has(left)) ||
        (original !== right && next.items.has(right)) ||
        (original !== left && original !== right && previous.items.has(original))) continue;
    const a = previous.items.get(left);
    const b = previous.items.get(right);
    const result = next.items.get(original);
    if (!a || !b || !result) continue;
    add(original, 'joined', [a, b], [result]);
    for (const id of [original, left, right]) grouped.add(id);
  }
  const list = (placement: Placement | undefined) =>
    placement ? [placement] : [];
  const itemChanges = new Map(diff.items.map((change) => [change.id, change]));
  for (const id of new Set([...previous.items.keys(), ...next.items.keys()])) {
    const change = itemChanges.get(id);
    const direction = change?.direction;
    const prior = previous.items.get(id);
    const following = next.items.get(id);
    const kind = !prior ? 'added' : !following ? 'removed' :
      change?.kind === 'slipped' || change?.kind === 'replaced' ? change.kind :
      prior.end - prior.start !== following.end - following.start &&
      Math.abs((prior.end - prior.start) - (following.end - following.start)) > 1e-8 ? 'resized' :
      prior.track !== following.track || prior.start !== following.start ? 'moved' : 'changed';
    const key = JSON.stringify(['item', id]);
    if (grouped.has(id) || relationships.has(id) ||
        previous.ambiguous.has(key) || next.ambiguous.has(key)) continue;
    const old = previous.items.get(id);
    const item = next.items.get(id);
    if ((!old && !item) || (old && item && old.track === item.track &&
        old.data === item.data && old.start === item.start && old.end === item.end &&
        kind !== 'slipped' && kind !== 'replaced')) continue;
    grouped.add(id);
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
  for (const id of new Set([...previous.tracks.keys(), ...next.tracks.keys()])) {
    const key = JSON.stringify(['row', id]);
    if (previous.ambiguous.has(key) || next.ambiguous.has(key)) continue;
    const old = previous.tracks.get(id);
    const track = next.tracks.get(id);
    if (!old && !track) continue;
    if (old && track && old.row === track.row && old.data === track.data) continue;
    add(id, !old ? 'added' : !track ? 'removed' : old.row !== track.row ? 'moved' : 'changed', list(old), list(track));
  }
  if (diff.markers) {
    for (const [id, marker] of next.markers) {
      if (previous.ambiguous.has(JSON.stringify(['marker', id]))) continue;
      const old = previous.markers.get(id);
      if (!old) add(id, 'added', [], [marker]);
      else if (old.start !== marker.start) add(id, 'moved', [old], [marker]);
      else if (old.label !== marker.label) add(id, 'changed', [old], [marker]);
    }
    for (const [id, marker] of previous.markers)
      if (!next.markers.has(id) && !next.ambiguous.has(JSON.stringify(['marker', id])))
        add(id, 'removed', [marker], []);
  }
  // Project settings have no rendered timeline endpoint.
  return edits;
}

function placementKey(placement: Placement, label = false) {
  const role = placement.track !== undefined ? 'item' :
    placement.kind === 'marker' ? 'marker' : label ? 'label' : 'row';
  return partKey({ role, id: placement.id });
}

function measuredChanges(edits: Edit[], before: RenderedTimeline, after: RenderedTimeline, comparing: boolean) {
  const old = renderedIndex(before, before.generation, false);
  const current = renderedIndex(after, comparing ? after.comparison! : after.generation, comparing);
  const changes = new Map<string, Edit>();
  for (const edit of edits) {
    for (const placement of [...edit.before, ...edit.after]) {
      changes.set(placementKey(placement), edit);
      if (placement.kind === 'track' && placement.track === undefined)
        changes.set(placementKey(placement, true), edit);
    }
  }
  return { old, current, changes };
}

export function element(className: string, text?: string) {
  const node = document.createElement('div');
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function sameVersion(a: Version, b: Version) {
  return a.generation === b.generation && a.revision === b.revision;
}

type DisplayPair = {
  before: RenderedTimeline | undefined;
  after: RenderedTimeline;
  previous: Version | null;
  shown: Version;
  comparison: Version | null;
};

export class TimelineMotion {
  private pair: DisplayPair | undefined;
  private waiting: { before: Timeline; version: Version } | undefined;
  private played: Version | undefined;
  private active: { stage: HTMLElement; animations: Animation[] } | undefined;
  private readonly status = element('motion-queue');

  constructor(private layer: HTMLElement, private viewport: HTMLElement) {
    layer.setAttribute('aria-hidden', 'true');
    layer.inert = true;
    layer.style.pointerEvents = 'none';
    layer.append(this.status);
    this.report(0);
    reducedMotion.addEventListener('change', () => this.invalidate());
    window.addEventListener('resize', () => this.invalidate());
  }

  private report(remaining: number) {
    this.layer.dataset.remaining = String(remaining);
    this.status.hidden = !remaining;
    this.status.textContent = remaining + (remaining === 1 ? ' EDIT QUEUED' : ' EDITS QUEUED');
  }

  stop() {
    const active = this.active;
    this.active = undefined;
    if (active) {
      for (const animation of active.animations) animation.cancel();
      active.stage.remove();
    }
    this.report(0);
  }

  invalidate() {
    this.stop();
    this.pair = undefined;
    this.waiting = undefined;
  }

  display(before: RenderedTimeline | undefined, after: RenderedTimeline | undefined,
    previous: Version | null, shown: Version | null, comparison: Version | null) {
    this.stop();
    this.pair = undefined;
    if (!shown || !after) {
      this.waiting = undefined;
      this.played = undefined;
      return;
    }
    this.pair = { before, after, previous, shown, comparison };
    const pending = this.waiting;
    const alreadyPlayed = this.played && sameVersion(this.played, shown);
    this.waiting = undefined;
    if (pending) this.enqueue(pending.before, pending.version);
    // A comparison uses the displayed order. Promotion can move those same
    // ghosts to a different row even when the edit was already acknowledged.
    if (previous && before && !sameVersion(previous, shown) &&
        before.comparison === shown.generation && alreadyPlayed &&
        this.played && sameVersion(this.played, shown) && shown.baseGeneration === previous.generation &&
        !reducedMotion.matches) {
      this.play(previous.timeline, shown, before, after, false, true);
    }
  }

  enqueue(before: Timeline, version: Version) {
    const pair = this.pair;
    if (this.played && (sameVersion(this.played, version) ||
        (pair?.comparison && sameVersion(this.played, pair.comparison) &&
         version.generation < this.played.generation))) return;
    if (version.baseGeneration === null || version.generation <= version.baseGeneration) return;
    const comparing = !!pair?.comparison && sameVersion(pair.comparison, version);
    if (!pair || (!comparing && !sameVersion(pair.shown, version))) {
      if (pair && version.generation <= Math.max(pair.shown.generation, pair.comparison?.generation ?? 0)) return;
      if (!this.waiting || version.generation >= this.waiting.version.generation)
        this.waiting = { before, version };
      return;
    }
    const base = comparing ? pair.shown : pair.previous;
    const source = comparing ? pair.after : pair.before;
    const destination = comparing ? pair.comparison : pair.shown;
    if (!base || !source || !destination || base.generation !== version.baseGeneration ||
        source.generation !== base.generation || destination.baseGeneration !== base.generation ||
        JSON.stringify(base.timeline) !== JSON.stringify(before) ||
        JSON.stringify(destination.timeline) !== JSON.stringify(version.timeline)) return;
    this.played = version;
    this.layer.dataset.queuedGeneration = String(version.generation);
    this.stop();
    if (!reducedMotion.matches) this.play(base.timeline, version, source, pair.after, comparing, false);
  }

  private play(base: Timeline, version: Version, before: RenderedTimeline,
    after: RenderedTimeline, comparing: boolean, promotion: boolean) {
    const edits = editsFor(base, version);
    if (!edits.length) return;
    const { old, current, changes } = measuredChanges(edits, before, after, comparing);
    const ghosts = promotion ? renderedIndex(before, version.generation, true) : new Map<string, RenderedPart>();
    const prior = index(base);
    const next = index(version.timeline);
    const stage = element('motion-stage');
    stage.dataset.generation = String(version.generation);
    Object.assign(stage.style, { position: 'absolute', inset: '0', pointerEvents: 'none' });
    this.layer.append(stage);
    const hidden: Animation[] = [];
    const represented = new Set<Edit>();
    const geometry = () => {
      const rect = this.viewport.getBoundingClientRect();
      return [rect.left, rect.top, rect.width, rect.height, this.viewport.scrollLeft, this.viewport.scrollTop].join(',');
    };
    const initial = geometry();
    const mount = (part: RenderedPart, action: string, edit?: Edit, hideTarget = true) => {
      const image = part.image.cloneNode(true) as HTMLElement;
      const canvases = part.image.querySelectorAll('canvas');
      image.querySelectorAll('canvas').forEach((canvas, i) => {
        const source = canvases[i];
        if (source?.width && source.height) canvas.getContext('2d')?.drawImage(source, 0, 0);
      });
      image.dataset.motionItem = part.id;
      image.dataset.motionRole = part.role;
      image.removeAttribute('data-item');
      image.removeAttribute('data-stable');
      const mask = mountedImage(stage, image, part.rect, part.clip);
      mask.dataset.action = action;
      mask.dataset.editId = edit?.id ?? part.id;
      mask.style.zIndex = part.role === 'row' ? '0' : '1';
      if (hideTarget && part.role !== 'row') {
        // Keep the real target interactive until the whole stage settles or is cancelled.
        hidden.push(part.target.animate([{ opacity: 0 }, { opacity: 0 }], { duration: 1, fill: 'both' }));
      }
      if (edit) represented.add(edit);
      return { node: image, rect: part.rect, mask };
    };
    const rippleDelays = new Map<string, number>();
    for (const ripple of version.diff.ripples) {
      const visible = ripple.items.filter((id) => {
        const part = current.get(partKey({ role: 'item', id }));
        return part && intersects(part);
      });
      visible.forEach((id, i) => rippleDelays.set(id, 90 + Math.min(210, i * 42)));
    }
    const snapshot = (part: RenderedPart) => ({ node: part.image, rect: part.rect });
    const paint = (from: RenderedPart | undefined, to: RenderedPart | undefined, action: string, edit?: Edit) => {
      const part = to ?? from;
      if (!part || (!(from && intersects(from)) && !(to && intersects(to)))) return;
      const start = from?.rect ?? part.rect;
      const end = to?.rect ?? part.rect;
      if (Math.min(start.width, start.height, end.width, end.height) <= 0) return;
      const movingGhost = promotion && from?.comparison && to;
      const mounted = mount(part, movingGhost ? 'moved' : action, edit, !!to);
      const { node: image, mask } = mounted;
      const { clip } = part;
      if (movingGhost) {
        shift(image, start, end, 'moved');
      } else if (part.role !== 'item') {
        if (from && to && displaced(start, end)) shift(image, start, end, 'moved');
        else animateBounds(image, action, start, end, !from ? 'enter' : !to ? 'leave' : 'move');
      } else if (!to) {
        remove(mask, clip, mounted, clip.left, clip.right);
      } else if (action === 'transition-added') {
        mask.style.zIndex = '3';
        revealTransition(mask, clip, image, end);
      } else if (!from) {
        enter(image, end.width);
      } else if (action === 'trimmed') {
        trim(image, start, end);
      } else if (action === 'replaced') {
        replace(image, snapshot(from), end, []);
      } else if (action === 'slipped') {
        if (displaced(start, end)) shift(image, start, end, 'moved');
        slip(image, end.width, edit?.direction ?? 1, []);
      } else if (action === 'ripple') {
        shift(image, start, end, 'ripple', rippleDelays.get(part.id));
      } else if (displaced(start, end)) {
        shift(image, start, end, 'moved');
      } else {
        highlight(image);
      }
    };
    const grouped = new Set<string>();
    for (const edit of edits) {
      if (edit.action !== 'split' && edit.action !== 'joined') continue;
      const split = edit.action === 'split';
      for (const placement of [...edit.before, ...edit.after]) grouped.add(placementKey(placement));
      if (promotion) {
        for (const placement of edit.after) {
          const key = placementKey(placement);
          const ghost = ghosts.get(key);
          const destination = current.get(key);
          if (ghost && destination && displaced(ghost.rect, destination.rect))
            paint(ghost, destination, 'moved', edit);
        }
        continue;
      }
      const pieces = split ? edit.after : edit.before;
      const parts = split ? current : old;
      const left = parts.get(placementKey(pieces[0]!));
      const right = parts.get(placementKey(pieces[1]!));
      const whole = (split ? old : current).get(placementKey((split ? edit.before : edit.after)[0]!));
      if (!left || !right || !whole || ![left, right, whole].some(intersects) ||
          [left, right, whole].some(({ rect }) => rect.width <= 0 || rect.height <= 0)) continue;
      if (split) {
        const a = mount(left, edit.action, edit);
        const b = mount(right, edit.action, edit);
        b.mask.style.zIndex = '2';
        if (!comparing && intersects(whole)) {
          // Exchange the intact clip for its two children at blade contact.
          const source = mount(whole, edit.action, edit, false);
          source.node.animate([{ opacity: 1 }, { opacity: 0 }], {
            duration: 73, easing: 'steps(1, end)', fill: 'both',
          });
          for (const piece of [a.node, b.node]) {
            piece.animate([{ opacity: 0 }, { opacity: 1 }], {
              duration: 73, easing: 'steps(1, end)', fill: 'both',
            });
          }
        }
        cut(b.mask, right.clip, a.node, b);
      } else {
        const result = mount(whole, edit.action, edit);
        join(result.mask, whole.clip, result.node, snapshot(left), snapshot(right));
      }
    }
    for (const key of new Set([...old.keys(), ...current.keys()])) {
      if (grouped.has(key)) continue;
      const edit = changes.get(key);
      const from = ghosts.get(key) ?? old.get(key);
      const to = current.get(key);
      const part = to ?? from;
      if (!part) continue;
      const identity = partKey({ role: part.role === 'label' ? 'row' : part.role, id: part.id });
      if (prior.ambiguous.has(identity) || next.ambiguous.has(identity)) continue;
      if (comparing && (!to || !edit)) continue;
      if (from && to) {
        const moved = displaced(from.rect, to.rect);
        if (!moved && (!edit || (promotion && ghosts.has(key)))) continue;
        if (!edit) {
          // Only follow a genuine row shift, never a change in sheet width.
          const track = part.track ?? part.id;
          const oldTrack = prior.tracks.get(track);
          const newTrack = next.tracks.get(track);
          if (part.role === 'marker' || !oldTrack || !newTrack || oldTrack.row === newTrack.row ||
              from.rect.top === to.rect.top) continue;
        }
        if (comparing && part.role !== 'item') continue;
        paint(from, to, edit?.action ?? 'moved', edit);
      } else if (edit && !edit.before.length && to) {
        paint(undefined, to, edit.action, edit);
      } else if (edit && !edit.after.length && from && !comparing) {
        paint(from, undefined, edit.action, edit);
      }
    }
    const effects = stage.getAnimations({ subtree: true });
    if (!effects.length) {
      stage.remove();
      for (const animation of hidden) animation.cancel();
      return;
    }
    const active = { stage, animations: [...effects, ...hidden] };
    this.active = active;
    this.report(Math.max(1, represented.size));
    const verify = () => {
      if (this.active !== active) return;
      if (initial !== geometry()) this.invalidate();
      else requestAnimationFrame(verify);
    };
    requestAnimationFrame(verify);
    const finish = () => {
      if (this.active === active) this.stop();
    };
    void Promise.all(active.animations.map((animation) => animation.finished)).then(finish, finish);
  }
}
