import { clamp, clock, seconds } from './protocol.js';
import type { Item, Position, Timeline, Version } from './protocol.js';
import {
  layoutTimeline,
  visibleMarkers as markersInRange,
  type TimelineItems,
} from './timeline-layout.js';
import { TimelineMedia } from './timeline-media.js';
import {
  capturePart,
  element,
  reducedMotion,
  TimelineMotion,
  type RenderedPart,
  type RenderedTimeline,
} from './timeline-motion.js';

type ClipNode = { node: HTMLElement; caption: HTMLElement; item: Item };
type RowNode = {
  node: HTMLElement;
  label: HTMLElement;
  clips: Map<string, ClipNode>;
  index: TimelineItems | undefined;
};

export class TimelineView {
  private shown: Version | null = null;
  private candidate: Version | null = null;
  private layout: ReturnType<typeof layoutTimeline> = null;
  private position: Position | null = null;
  private target: Position | null = null;
  private pxPerSecond = 80;
  private viewportWidth = 0;
  private scrollLeft = 0;
  private queued = 0;
  private readonly items = new Map<string, ClipNode>();
  private readonly rows = new Map<string, RowNode>();
  private readonly markers = new Map<string, HTMLElement>();
  private readonly ticks = new Map<number, HTMLElement>();
  private readonly media = new TimelineMedia();
  private readonly motion: TimelineMotion | undefined;
  private readonly ruler = element('ruler');
  private readonly head = element('head');
  private readonly goal = element('head target');
  private active = new Set<string>();
  private measurement:
    | {
        label: number;
        row: number;
        ruler: number;
        clipTop: number;
        clipHeight: number;
      }
    | undefined;
  selection: string | undefined;
  private select(id: string | undefined) {
    if (this.selection)
      this.items.get(this.selection)?.node.removeAttribute('data-selected');
    this.selection = id;
    if (id) this.items.get(id)?.node.setAttribute('data-selected', '');
  }
  private pointer: number | null = null;

  constructor(
    private viewport: HTMLElement,
    private sheet: HTMLElement,
    private seek: (frame: number, timeline: Timeline, settled: boolean) => void,
    layer?: HTMLElement,
  ) {
    if (layer) this.motion = new TimelineMotion(layer, viewport);
    this.ruler.append(element('label', 'Time'));
    sheet.append(this.ruler, this.head, this.goal);
    const redraw = () => {
      if (this.queued) return;
      this.queued = requestAnimationFrame(() => {
        this.queued = 0;
        this.draw();
      });
    };
    viewport.addEventListener('scroll', () => {
      this.motion?.invalidate();
      redraw();
    }, { passive: true });
    let width = viewport.clientWidth;
    let height = viewport.clientHeight;
    new ResizeObserver(() => {
      if (width !== viewport.clientWidth || height !== viewport.clientHeight) {
        width = viewport.clientWidth;
        height = viewport.clientHeight;
        this.motion?.invalidate();
      }
      this.measurement = undefined;
      redraw();
    }).observe(viewport);
    sheet.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || (event.target as HTMLElement).closest('.label'))
        return;
      const node = (event.target as HTMLElement).closest<HTMLElement>(
        '.clip[data-stable]',
      );
      this.select(node?.dataset.item);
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
    sheet.addEventListener('lostpointercapture', end);
  }

  private captureRendered(current: Version, comparison: Version | null): RenderedTimeline {
    const regions = this.visibleRegions();
    const parts: RenderedPart[] = [];
    const generation = current.generation;
    const currentTracks = new Set(current.timeline.tracks.map(({ id }) => id));
    for (const [track, row] of this.rows) {
      if (!row.node.isConnected) continue;
      const ghost = !currentTracks.has(track);
      const owner = ghost ? comparison : current;
      if (owner) {
        const identity = { id: track, generation: owner.generation, comparison: ghost };
        parts.push(capturePart(row.node, { ...identity, role: 'row' }, regions.content));
        parts.push(capturePart(row.label, { ...identity, role: 'label' }, regions.label));
      }
      for (const [key, { node, item }] of row.clips) {
        const isComparison = key.startsWith('ghost:');
        const version = isComparison ? comparison : current;
        if (!version || !node.isConnected) continue;
        parts.push(capturePart(node, {
          role: 'item', id: item.id, track,
          generation: version.generation, comparison: isComparison,
        }, regions.content));
      }
    }
    for (const [id, node] of this.markers) {
      if (node.isConnected) parts.push(capturePart(node, {
        role: 'marker', id, generation, comparison: false,
      }, regions.ruler));
    }
    return { generation, comparison: comparison?.generation, parts };
  }

  private visibleRegions() {
    const viewport = this.viewport.getBoundingClientRect();
    const left = viewport.left + this.viewport.clientLeft;
    const top = viewport.top + this.viewport.clientTop;
    const right = left + this.viewport.clientWidth;
    const bottom = top + this.viewport.clientHeight;
    const ruler = this.ruler.getBoundingClientRect();
    const label = this.ruler.querySelector('.label')!.getBoundingClientRect();
    const divider = Math.max(left, Math.min(right, label.right));
    const body = Math.max(top, Math.min(bottom, ruler.bottom));
    return {
      label: new DOMRectReadOnly(left, body, divider - left, bottom - body),
      content: new DOMRectReadOnly(divider, body, right - divider, bottom - body),
      ruler: new DOMRectReadOnly(divider, top, right - divider, body - top),
    };
  }

  private measure() {
    if (!this.measurement) {
      const style = getComputedStyle(this.sheet);
      this.measurement = {
        label: Number.parseFloat(style.getPropertyValue('--label-width')),
        row: Number.parseFloat(style.getPropertyValue('--row-height')),
        ruler: this.ruler.offsetHeight || 29,
        clipTop: Number.parseFloat(style.getPropertyValue('--clip-top')),
        clipHeight: Number.parseFloat(style.getPropertyValue('--clip-height')),
      };
    }
    return this.measurement;
  }

  private seekAt(event: PointerEvent, settled: boolean) {
    const model = this.layout?.model;
    if (!model?.frameCount) return false;
    const x =
      event.clientX -
      this.sheet.getBoundingClientRect().left -
      this.measure().label;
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

  private resizeSheet() {
    const { label, row, ruler } = this.measure();
    const model = this.layout?.model;
    const pending = this.layout?.pending?.timeline;
    const modelSeconds = model ? seconds(model.frameCount, model.frameRate) : 0;
    const pendingSeconds = pending
      ? seconds(pending.frameCount, pending.frameRate)
      : 0;
    const width = Math.max(
      this.viewport.clientWidth,
      label + Math.max(modelSeconds, pendingSeconds) * this.pxPerSecond + 24,
    );
    this.sheet.style.width = width + 'px';
    this.sheet.style.height =
      ruler + (this.layout?.rows.length ?? 0) * row + 'px';
    return width;
  }

  zoom(level: number) {
    const middle = Math.max(
      0,
      (this.viewport.clientWidth - this.measure().label) / 2,
    );
    const anchor = (this.viewport.scrollLeft + middle) / this.pxPerSecond;
    const scale = 10 * 2 ** level;
    if (scale !== this.pxPerSecond) this.motion?.invalidate();
    this.pxPerSecond = scale;
    this.resizeSheet();
    this.viewport.scrollLeft = Math.max(0, anchor * this.pxPerSecond - middle);
    this.draw();
  }

  show(shown: Version | null, candidate: Version | null) {
    const same = (a: Version | null, b: Version | null) =>
      a?.generation === b?.generation && a?.revision === b?.revision;
    const previous = this.shown;
    const accepted = !same(previous, shown);
    if (!accepted && same(this.candidate, candidate)) return;
    if (
      accepted &&
      this.selection &&
      !shown?.timeline.tracks.some((track) =>
        track.items.some((item) => item.id === this.selection && item.stable),
      )
    )
      this.select(undefined);
    this.motion?.stop();
    const before = previous && this.motion
      ? this.captureRendered(previous, this.layout?.comparison ?? null)
      : undefined;
    this.shown = shown;
    this.candidate = candidate;
    this.layout = layoutTimeline(shown, candidate);
    this.media.retain(shown?.generation, candidate?.generation);
    this.draw();
    if (this.motion)
      this.motion.display(
        before,
        shown ? this.captureRendered(shown, this.layout?.comparison ?? null) : undefined,
        previous,
        shown,
        this.layout?.comparison ?? null,
      );
  }

  enqueue(before: Timeline, version: Version) {
    this.motion?.enqueue(before, version);
  }

  reveal(frame: number, model: Timeline) {
    const width = this.viewportWidth - this.measure().label;
    const left = seconds(frame, model.frameRate) * this.pxPerSecond;
    if (
      width > 0 &&
      (left < this.scrollLeft || left >= this.scrollLeft + width)
    )
      this.viewport.scrollLeft = Math.max(0, left - width / 2);
  }

  move(position: Position | null, target: Position | null, follow = false) {
    const moved =
      position?.frame !== this.position?.frame ||
      position?.rate !== this.position?.rate;
    this.position = position;
    this.target = target;
    const model = this.layout?.model;
    this.head.hidden = !position || !model?.frameCount;
    this.goal.hidden = !target || !model?.frameCount;
    if (!model) return;
    const frame = clamp(position, model);
    const label = this.measure().label;
    const x = (frame: number) =>
      label + seconds(frame, model.frameRate) * this.pxPerSecond;
    if (!this.head.hidden) {
      const head = x(frame);
      this.head.style.left = head + 'px';
      if (follow && this.pointer === null) {
        // draw() refreshes these on scroll and resize. Reading geometry
        // after moving the playhead forces layout on every video frame.
        const visible = this.viewportWidth - label;
        const offset = head - this.scrollLeft - label;
        // Leave room ahead of the playhead and redraw the virtualized clips
        // once per page instead of on every video frame.
        if (visible > 0 && (offset < 0 || offset > visible * 0.85))
          this.viewport.scrollLeft = Math.max(0, head - label - visible * 0.2);
      }
    }
    if (!this.goal.hidden)
      this.goal.style.left = x(clamp(target, model)) + 'px';
    if (moved) this.markActive(frame);
  }

  private markActive(frame: number) {
    const active = new Set<string>();
    if (this.shown) {
      for (const { index } of this.rows.values()) {
        for (const item of index?.visible(frame, frame) ?? []) {
          if (frame < item.end && this.items.has(item.id)) active.add(item.id);
        }
      }
    }
    for (const id of this.active) {
      const node = this.items.get(id)?.node;
      if (node && !active.has(id)) node.dataset.active = 'false';
    }
    for (const id of active)
      if (!this.active.has(id))
        this.items.get(id)!.node.dataset.active = 'true';
    this.active = active;
  }

  private removeClip(clip: ClipNode) {
    if (this.items.get(clip.item.id) === clip) {
      this.items.delete(clip.item.id);
      this.active.delete(clip.item.id);
    }
    clip.node.remove();
  }

  private removeRow(id: string, row: RowNode) {
    for (const clip of row.clips.values()) this.removeClip(clip);
    row.node.remove();
    this.rows.delete(id);
  }

  private drawTicks(first: number, last: number, label: number) {
    const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60];
    const step = steps.find((step) => step * this.pxPerSecond >= 72) ?? 60;
    const until = (last - label) / this.pxPerSecond;
    const visible = new Set<number>();
    for (
      let i = Math.max(
        0,
        Math.floor((first - label) / this.pxPerSecond / step),
      );
      i * step <= until;
      i++
    ) {
      const key = Math.round(i * step * 10);
      visible.add(key);
      let tick = this.ticks.get(key);
      if (!tick) {
        tick = element('tick');
        tick.append(document.createElement('span'));
        this.ruler.append(tick);
        this.ticks.set(key, tick);
      }
      const stamp = clock(i * step, step < 1 ? 1 : 0);
      if (tick.firstElementChild!.textContent !== stamp)
        tick.firstElementChild!.textContent = stamp;
      tick.style.left = label + i * step * this.pxPerSecond + 'px';
    }
    for (const [key, tick] of this.ticks) {
      if (visible.has(key)) continue;
      tick.remove();
      this.ticks.delete(key);
    }
  }

  private draw() {
    if (!this.layout) {
      for (const [id, row] of this.rows) this.removeRow(id, row);
      for (const marker of this.markers.values()) marker.remove();
      this.markers.clear();
    }
    this.media.beginDraw();
    this.ruler.hidden = !this.layout;
    if (!this.layout) {
      this.move(this.position, this.target);
      this.media.endDraw();
      return;
    }

    const { model, comparison, changes, changedTracks, rows } = this.layout;
    const { label, row: rowHeight, ruler } = this.measure();
    const width = this.resizeSheet();
    const left = this.viewport.scrollLeft;
    const top = this.viewport.scrollTop;
    this.scrollLeft = left;
    this.viewportWidth = this.viewport.clientWidth;
    const first = left + label - 90;
    const last = left + this.viewportWidth + 90;
    const x = (frame: number, timeline: Timeline) =>
      label + seconds(frame, timeline.frameRate) * this.pxPerSecond;
    const visibleItems = (index: TimelineItems, timeline: Timeline) => {
      const rate =
        timeline.frameRate.numerator / timeline.frameRate.denominator;
      return index.visible(
        ((first - label) * rate) / this.pxPerSecond,
        ((last - label) * rate) / this.pxPerSecond,
      );
    };
    this.drawTicks(first, Math.min(last, width), label);
    const firstRow = Math.max(0, Math.floor((top - ruler) / rowHeight) - 1);
    const lastRow = Math.min(
      rows.length,
      Math.ceil((top + this.viewport.clientHeight - ruler) / rowHeight) + 1,
    );
    const thumbnailGeneration =
      !reducedMotion.matches && comparison?.revision
        ? comparison.generation
        : undefined;

    const visibleRows = new Set<string>();
    for (let index = firstRow; index < lastRow; index++) {
      const entry = rows[index]!;
      const { track } = entry;
      visibleRows.add(track.id);
      let row = this.rows.get(track.id);
      if (!row) {
        const node = element('track');
        const label = element('label');
        node.append(label);
        this.sheet.insertBefore(node, this.head);
        row = { node, label, clips: new Map(), index: entry.items };
        this.rows.set(track.id, row);
      }
      row.index = entry.items;
      row.node.dataset.kind = track.kind;
      row.node.dataset.track = track.id;
      row.node.style.top = ruler + index * rowHeight + 'px';
      row.node.classList.toggle('alternate', index % 2 === 1);
      row.node.classList.toggle('pending', changedTracks.has(track.id));
      if (row.label.textContent !== track.name) {
        row.label.textContent = track.name;
        row.label.title = track.name;
      }

      const visible = new Set<string>();
      let lastNode = row.label;
      const add = (item: Item, timeline: Timeline, ghost: boolean) => {
        const key = (ghost ? 'ghost:' : 'current:') + item.id;
        visible.add(key);
        let clip = row.clips.get(key);
        if (!clip) {
          const node = element(ghost ? 'clip ghost' : 'clip');
          const caption = document.createElement('span');
          caption.className = 'clip-label';
          node.append(caption);
          node.dataset.item = item.id;
          if (!ghost) node.dataset.active = 'false';
          clip = { node, caption, item };
          row.clips.set(key, clip);
        }
        clip.item = item;
        const { node, caption } = clip;
        if (caption.textContent !== item.label) {
          caption.textContent = item.label;
          node.title = item.label;
        }
        node.toggleAttribute(
          'data-selected',
          !ghost && item.id === this.selection,
        );
        node.toggleAttribute('data-stable', !ghost && item.stable);
        node.dataset.kind = item.kind;
        node.classList.toggle('audio-clip', track.kind === 'audio');
        const start = x(item.start, timeline);
        const width = x(item.end, timeline) - start;
        node.style.left = start + 'px';
        node.style.width = Math.max(3, width) + 'px';
        if (item.anchor !== undefined)
          node.dataset.anchor = String(x(item.anchor, timeline) - start);
        else if (node.dataset.anchor !== undefined) delete node.dataset.anchor;
        const change = changes.get(item.id);
        if (ghost) {
          if (
            thumbnailGeneration !== undefined &&
            item.hasThumbnails &&
            (change === 'slipped' || change === 'replaced')
          )
            this.media.motionImages(thumbnailGeneration, item.id);
        } else {
          if (this.shown)
            this.media.decorate(node, item, this.shown.generation, width);
          node.classList.toggle('removing', change === 'removed');
          node.removeAttribute('data-motion-pending');
          this.items.set(item.id, clip);
        }
        if (lastNode.nextElementSibling !== node) lastNode.after(node);
        lastNode = node;
      };
      if (entry.items)
        for (const item of visibleItems(entry.items, model))
          add(item, model, !this.shown);
      if (entry.ghosts && comparison)
        for (const item of visibleItems(entry.ghosts, comparison.timeline))
          add(item, comparison.timeline, true);
      for (const [key, clip] of row.clips) {
        if (visible.has(key)) continue;
        this.removeClip(clip);
        row.clips.delete(key);
      }
    }
    for (const [id, row] of this.rows)
      if (!visibleRows.has(id)) this.removeRow(id, row);

    const visibleMarkers = new Set<string>();
    const pixelsPerFrame = seconds(1, model.frameRate) * this.pxPerSecond;
    for (const marker of markersInRange(
      model.markers,
      Math.floor((first - label) / pixelsPerFrame),
      Math.ceil((last - label) / pixelsPerFrame),
    )) {
      const at = x(marker.frame, model);
      if (at < first || at > last) continue;
      visibleMarkers.add(marker.id);
      let node = this.markers.get(marker.id);
      if (!node) {
        node = element('marker');
        node.append(document.createElement('span'));
        this.sheet.insertBefore(node, this.head);
        this.markers.set(marker.id, node);
      }
      node.style.left = at + 'px';
      if (node.firstElementChild!.textContent !== marker.label)
        node.firstElementChild!.textContent = marker.label;
    }
    for (const [id, node] of this.markers) {
      if (visibleMarkers.has(id)) continue;
      node.remove();
      this.markers.delete(id);
    }
    this.move(this.position, this.target);
    this.markActive(clamp(this.position, model));

    this.media.endDraw();
  }
}
