import { clamp, clock, seconds } from './protocol.js';
import type { Change, Item, Position, Timeline, Version } from './protocol.js';

function element(className: string, text?: string) {
  const node = document.createElement('div');
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const motion = { duration: 220, easing: 'cubic-bezier(.2,.7,.3,1)' };

export class TimelineView {
  private shown: Version | null = null;
  private candidate: Version | null = null;
  private position: Position | null = null;
  private target: Position | null = null;
  private pxPerSecond = 80;
  private queued = 0;
  private items = new Map<string, { node: HTMLElement; item: Item }>();
  private tracks = new Map<string, HTMLElement>();
  private head = element('head');
  private goal = element('head target');
  private pointer: number | null = null;

  constructor(
    private viewport: HTMLElement,
    private sheet: HTMLElement,
    private seek: (frame: number, timeline: Timeline, settled: boolean) => void,
  ) {
    const redraw = () => {
      if (this.queued) return;
      this.queued = requestAnimationFrame(() => {
        this.queued = 0;
        this.draw();
      });
    };
    viewport.addEventListener('scroll', redraw, { passive: true });
    new ResizeObserver(redraw).observe(viewport);
    sheet.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || (event.target as HTMLElement).closest('.label'))
        return;
      if (!this.seekAt(event, false)) return;
      this.pointer = event.pointerId;
      sheet.setPointerCapture(event.pointerId);
    });
    sheet.addEventListener('pointermove', (event) => {
      if (this.pointer === event.pointerId) this.seekAt(event, false);
    });
    const end = (event: PointerEvent) => {
      if (this.pointer !== event.pointerId) return;
      this.pointer = null;
      this.seekAt(event, true);
    };
    sheet.addEventListener('pointerup', end);
    sheet.addEventListener('pointercancel', end);
  }

  private model() {
    return this.shown?.timeline ?? this.candidate?.timeline;
  }

  private labelWidth() {
    return Number.parseFloat(
      getComputedStyle(this.sheet).getPropertyValue('--label-width'),
    );
  }

  private seekAt(event: PointerEvent, settled: boolean) {
    const model = this.model();
    if (!model?.frameCount) return false;
    const x =
      event.clientX -
      this.sheet.getBoundingClientRect().left -
      this.labelWidth();
    const rate = model.frameRate;
    const frame = Math.min(
      model.frameCount - 1,
      Math.max(
        0,
        Math.floor(
          ((x / this.pxPerSecond) * rate.numerator) / rate.denominator,
        ),
      ),
    );
    this.seek(frame, model, settled);
    return true;
  }

  zoom(level: number) {
    const label = this.labelWidth();
    const old = this.pxPerSecond;
    const middle = Math.max(0, (this.viewport.clientWidth - label) / 2);
    const anchor = (this.viewport.scrollLeft + middle) / old;
    this.pxPerSecond = 10 * 2 ** level;
    this.draw();
    this.viewport.scrollLeft = Math.max(0, anchor * this.pxPerSecond - middle);
    this.draw();
  }

  show(shown: Version | null, candidate: Version | null) {
    const same = (a: Version | null, b: Version | null) =>
      a?.generation === b?.generation && a?.revision === b?.revision;
    if (same(this.shown, shown) && same(this.candidate, candidate)) return;
    const previous = this.shown;
    this.shown = shown;
    this.candidate = candidate;
    this.draw(
      previous?.generation !== shown?.generation && shown ? shown : undefined,
    );
  }

  move(position: Position | null, target: Position | null) {
    const moved =
      position?.frame !== this.position?.frame ||
      position?.rate !== this.position?.rate;
    this.position = position;
    this.target = target;
    const timeline = this.model();
    if (!timeline) return;
    const frame = clamp(position, timeline);
    this.head.hidden = !position || !timeline.frameCount;
    this.goal.hidden = !target || !timeline.frameCount;
    const x = (frame: number) =>
      this.labelWidth() + seconds(frame, timeline.frameRate) * this.pxPerSecond;
    this.head.style.left = x(frame) + 'px';
    this.goal.style.left = x(clamp(target, timeline)) + 'px';
    if (moved)
      for (const { item, node } of this.items.values())
        node.dataset.active = String(frame >= item.start && frame < item.end);
  }

  private draw(animation?: Version) {
    const model = this.model();
    const previousItems = this.items;
    const previousTracks = this.tracks;
    this.items = new Map();
    this.tracks = new Map();
    if (!model) {
      this.sheet.replaceChildren();
      return;
    }
    const left = this.viewport.scrollLeft;
    const top = this.viewport.scrollTop;
    const label = this.labelWidth();
    const x = (frame: number, timeline = model) =>
      label + seconds(frame, timeline.frameRate) * this.pxPerSecond;
    const first = left + label - 90;
    const last = left + this.viewport.clientWidth + 90;
    const pending =
      this.shown && this.candidate?.generation !== this.shown.generation
        ? this.candidate
        : null;
    const paired = pending?.baseGeneration === this.shown?.generation;
    const changes = new Map<string, Change>(
      paired ? pending?.diff.items.map((entry) => [entry.id, entry]) : [],
    );
    const changeTracks = new Set(
      paired ? pending?.diff.tracks.map(({ id }) => id) : [],
    );
    const candidateTracks = new Map(
      pending?.timeline.tracks.map((track) => [track.id, track]),
    );
    const width = Math.max(
      this.viewport.clientWidth,
      x(model.frameCount) + 24,
      pending ? x(pending.timeline.frameCount, pending.timeline) + 24 : 0,
    );
    const animate = animation !== undefined && !reduced.matches;
    const old = animate
      ? new Map(
          [...previousItems].map(([id, { node }]) => [
            id,
            node.getBoundingClientRect(),
          ]),
        )
      : new Map<string, DOMRect>();
    const oldTracks = animate
      ? new Map(
          [...previousTracks].map(([id, node]) => [
            id,
            node.getBoundingClientRect(),
          ]),
        )
      : new Map<string, DOMRect>();
    const content = document.createDocumentFragment();
    const ruler = element('ruler');
    ruler.append(element('label', 'Time'));
    const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60];
    const step = steps.find((step) => step * this.pxPerSecond >= 72) ?? 60;
    const until = (Math.min(last, width) - label) / this.pxPerSecond;
    for (
      let i = Math.max(
        0,
        Math.floor((first - label) / this.pxPerSecond / step),
      );
      i * step <= until;
      i++
    ) {
      const tick = element('tick');
      const stamp = document.createElement('span');
      stamp.textContent = clock(i * step, step < 1 ? 1 : 0);
      tick.style.left = label + i * step * this.pxPerSecond + 'px';
      tick.append(stamp);
      ruler.append(tick);
    }
    content.append(ruler);
    const rowHeight = Number.parseFloat(
      getComputedStyle(this.sheet).getPropertyValue('--row-height'),
    );
    let rowIndex = 0;

    const add = (
      row: HTMLElement,
      item: Item,
      timeline: Timeline,
      ghost: boolean,
    ) => {
      const start = x(item.start, timeline);
      const end = x(item.end, timeline);
      if (end < first || start > last) return;
      const node = element('clip', item.label);
      node.title = item.label;
      node.dataset.kind = item.kind;
      node.dataset.item = item.id;
      node.style.left = start + 'px';
      node.style.width = Math.max(3, end - start) + 'px';
      if (ghost) node.classList.add('ghost');
      else {
        const change = changes.get(item.id);
        if (change?.kind === 'removed') node.classList.add('removing');
        const frame = clamp(this.position, model);
        node.dataset.active = String(frame >= item.start && frame < item.end);
        this.items.set(item.id, { node, item });
      }
      row.append(node);
    };
    const entries = [
      ...model.tracks,
      ...(paired
        ? [...candidateTracks.values()].filter(
            (entry) => !model.tracks.some(({ id }) => id === entry.id),
          )
        : []),
    ];
    const currentTracks = new Set(model.tracks.map(({ id }) => id));
    for (const track of entries) {
      const row = element('track');
      row.dataset.kind = track.kind;
      row.dataset.track = track.id;
      row.classList.toggle('pending', changeTracks.has(track.id));
      const name = element('label', track.name);
      name.title = track.name;
      row.append(name);
      content.append(row);
      const visible =
        ++rowIndex * rowHeight + 29 > top &&
        (rowIndex - 1) * rowHeight + 29 < top + this.viewport.clientHeight;
      if (!visible) continue;
      const isCurrent = currentTracks.has(track.id);
      if (isCurrent) {
        this.tracks.set(track.id, name);
        for (const item of track.items) add(row, item, model, !this.shown);
      }
      const ghost = candidateTracks.get(track.id);
      if (ghost && paired && pending)
        for (const item of ghost.items)
          if (changes.has(item.id)) add(row, item, pending.timeline, true);
    }
    for (const marker of model.markers) {
      const at = x(marker.frame);
      if (at < first || at > last) continue;
      const node = element('marker');
      const name = document.createElement('span');
      name.textContent = marker.label;
      node.style.left = at + 'px';
      node.append(name);
      content.append(node);
    }
    this.sheet.style.width = width + 'px';
    this.sheet.replaceChildren(content, this.head, this.goal);
    this.move(this.position, this.target);

    if (!animate) return;
    const diff = animation.diff;
    const changed = new Map(diff.items.map(({ id, kind }) => [id, kind]));
    for (const [id, { node }] of this.items) {
      const kind = changed.get(id);
      const before = old.get(id);
      if (before && (kind === 'moved' || kind === 'resized')) {
        const after = node.getBoundingClientRect();
        node.animate(
          [
            {
              left:
                Number.parseFloat(node.style.left) + before.x - after.x + 'px',
              transform: 'translateY(' + (before.y - after.y) + 'px)',
              width: before.width + 'px',
            },
            {
              left: node.style.left,
              transform: 'translateY(0)',
              width: node.style.width,
            },
          ],
          motion,
        );
      } else if (kind === 'changed') {
        node.animate(
          [{ filter: 'brightness(1.6)' }, { filter: 'brightness(1)' }],
          motion,
        );
      } else if (kind === 'added' || !before) {
        node.animate([{ opacity: 0.35 }, { opacity: 1 }], motion);
      }
    }
    const box = this.sheet.getBoundingClientRect();
    const exit = (node: HTMLElement, before: DOMRect) => {
      const copy = node.cloneNode(true) as HTMLElement;
      copy.classList.add('exit');
      Object.assign(copy.style, {
        position: 'absolute',
        left: before.x - box.x + 'px',
        top: before.y - box.y + 'px',
        width: before.width + 'px',
        height: before.height + 'px',
      });
      this.sheet.append(copy);
      const effect = copy.animate([{ opacity: 0.8 }, { opacity: 0 }], motion);
      effect.onfinish = () => copy.remove();
    };
    for (const [id, before] of old)
      if (changed.get(id) === 'removed')
        exit(previousItems.get(id)!.node, before);
    for (const change of diff.tracks) {
      const node = this.tracks.get(change.id);
      const before = oldTracks.get(change.id);
      if (node && change.kind === 'added')
        node.animate([{ opacity: 0.25 }, { opacity: 1 }], motion);
      if (before && change.kind === 'removed')
        exit(previousTracks.get(change.id)!, before);
      if (before && node && change.kind === 'moved')
        node.animate(
          [
            {
              transform:
                'translateY(' +
                (before.y - node.getBoundingClientRect().y) +
                'px)',
            },
            { transform: 'translateY(0)' },
          ],
          motion,
        );
    }
  }
}
