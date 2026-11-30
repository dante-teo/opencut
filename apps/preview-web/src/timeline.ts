import { clamp, clock, seconds } from './protocol.js';
import type { Item, Position, Timeline, Version } from './protocol.js';
import {
  animateRevision,
  captureTimeline,
  reducedMotion,
} from './timeline-motion.js';

function element(className: string, text?: string) {
  const node = document.createElement('div');
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export class TimelineView {
  private shown: Version | null = null;
  private candidate: Version | null = null;
  private position: Position | null = null;
  private target: Position | null = null;
  private pxPerSecond = 80;
  private queued = 0;
  private readonly items = new Map<string, { node: HTMLElement; item: Item }>();
  private readonly tracks = new Map<string, HTMLElement>();
  private readonly markers = new Map<string, HTMLElement>();
  private thumbnails?: {
    generation: number;
    clips: Map<string, HTMLImageElement[]>;
  };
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

  private clipThumbnails(generation: number, id: string) {
    if (this.thumbnails?.generation !== generation)
      this.thumbnails = { generation, clips: new Map() };
    const { clips } = this.thumbnails;
    const existing = clips.get(id);
    if (existing) return existing;
    const images = Array.from({ length: 3 }, (_, slot) => {
      const image = new Image();
      image.alt = '';
      image.decoding = 'async';
      image.addEventListener(
        'load',
        () => {
          image.dataset.ready = '';
        },
        { once: true },
      );
      image.src =
        'thumbnail/' + generation + '/' + encodeURIComponent(id) + '/' + slot;
      return image;
    });
    clips.set(id, images);
    return images;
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
      !reducedMotion.matches &&
        previous &&
        shown &&
        previous.generation !== shown.generation &&
        previous.generation === shown.baseGeneration
        ? shown
        : undefined,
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
    const labelWidth = this.labelWidth();
    const x = (frame: number) =>
      labelWidth + seconds(frame, timeline.frameRate) * this.pxPerSecond;
    this.head.style.left = x(frame) + 'px';
    this.goal.style.left = x(clamp(target, timeline)) + 'px';
    if (moved)
      for (const { item, node } of this.items.values())
        node.dataset.active = String(frame >= item.start && frame < item.end);
  }

  private draw(animation?: Version) {
    const { shown, candidate } = this;
    const model = this.model();
    const geometry = () =>
      captureTimeline(this.items, this.tracks, this.markers);
    const previous = animation ? geometry() : undefined;
    this.items.clear();
    this.tracks.clear();
    this.markers.clear();
    if (!model) {
      this.sheet.replaceChildren();
      return;
    }
    const left = this.viewport.scrollLeft;
    const top = this.viewport.scrollTop;
    const label = this.labelWidth();
    const frame = clamp(this.position, model);
    const x = (frame: number, timeline = model) =>
      label + seconds(frame, timeline.frameRate) * this.pxPerSecond;
    const first = left + label - 90;
    const last = left + this.viewport.clientWidth + 90;
    const pending =
      shown && candidate?.generation !== shown.generation ? candidate : null;
    const comparison =
      pending?.baseGeneration === shown?.generation ? pending : null;
    const changes = new Map(
      comparison?.diff.items.map(({ id, kind }) => [id, kind]),
    );
    const changeTracks = new Set(comparison?.diff.tracks.map(({ id }) => id));
    const candidateTracks = new Map(
      comparison?.timeline.tracks.map((track) => [track.id, track]),
    );
    const thumbnailGeneration =
      !reducedMotion.matches && comparison?.revision
        ? comparison.generation
        : undefined;
    const width = Math.max(
      this.viewport.clientWidth,
      x(model.frameCount) + 24,
      pending ? x(pending.timeline.frameCount, pending.timeline) + 24 : 0,
    );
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
    const add = (
      row: HTMLElement,
      item: Item,
      timeline: Timeline,
      ghost: boolean,
    ) => {
      const start = x(item.start, timeline);
      const end = x(item.end, timeline);
      if (end < first || start > last) return;
      const node = element('clip');
      const caption = document.createElement('span');
      caption.className = 'clip-label';
      caption.textContent = item.label;
      node.append(caption);
      node.title = item.label;
      node.dataset.kind = item.kind;
      node.dataset.item = item.id;
      node.classList.toggle('audio-clip', row.dataset.kind === 'audio');
      node.style.left = start + 'px';
      node.style.width = Math.max(3, end - start) + 'px';
      if (item.anchor !== undefined)
        node.dataset.anchor = String(x(item.anchor, timeline) - start);
      const change = changes.get(item.id);
      if (ghost) {
        node.classList.add('ghost');
        if (
          thumbnailGeneration !== undefined &&
          item.hasThumbnails &&
          (change === 'slipped' || change === 'replaced')
        )
          this.clipThumbnails(thumbnailGeneration, item.id);
      } else {
        if (change === 'removed') node.classList.add('removing');
        node.dataset.active = String(frame >= item.start && frame < item.end);
        this.items.set(item.id, { node, item });
      }
      row.append(node);
    };
    const currentTracks = new Set(model.tracks.map(({ id }) => id));
    const entries = [
      ...model.tracks,
      ...Array.from(candidateTracks.values()).filter(
        ({ id }) => !currentTracks.has(id),
      ),
    ];
    for (const [index, track] of entries.entries()) {
      const row = element('track');
      row.dataset.kind = track.kind;
      row.dataset.track = track.id;
      row.classList.toggle('pending', changeTracks.has(track.id));
      const name = element('label', track.name);
      name.title = track.name;
      row.append(name);
      content.append(row);
      const rowTop = index * rowHeight + 29;
      const visible =
        rowTop + rowHeight > top && rowTop < top + this.viewport.clientHeight;
      if (!visible) continue;
      if (currentTracks.has(track.id)) {
        this.tracks.set(track.id, name);
        for (const item of track.items) add(row, item, model, !shown);
      }
      const ghost = candidateTracks.get(track.id);
      if (ghost && comparison)
        for (const item of ghost.items)
          if (changes.has(item.id)) add(row, item, comparison.timeline, true);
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
      this.markers.set(marker.id, node);
    }
    this.sheet.style.width = width + 'px';
    this.sheet.replaceChildren(content, this.head, this.goal);
    this.move(this.position, this.target);

    if (animation && previous)
      animateRevision(
        { sheet: this.sheet, viewport: this.viewport, labelWidth: label },
        animation.diff,
        previous,
        geometry(),
        (id) =>
          this.items.get(id)?.item.hasThumbnails
            ? this.clipThumbnails(animation.generation, id)
            : [],
      );
  }
}
