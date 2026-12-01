import type { Item } from './protocol.js';

const thumbnailSlots = [0, 1, 2];
const fullFilmstripWidth = 132;

function thumbnailUrl(generation: number, id: string, slot: number) {
  return 'thumbnail/' + generation + '/' + encodeURIComponent(id) + '/' + slot;
}

function filmstrip(generation: number, item: Item, width: number) {
  const strip = document.createElement('div');
  strip.className = 'clip-filmstrip';
  const slots =
    item.kind !== 'image' && width >= fullFilmstripWidth ? thumbnailSlots : [1];
  for (const slot of slots) {
    const tile = document.createElement('div');
    tile.className = 'clip-thumbnail';
    tile.style.backgroundImage =
      'url("' + thumbnailUrl(generation, item.id, slot) + '")';
    strip.append(tile);
  }
  return strip;
}

function paintWaveform(canvas: HTMLCanvasElement, peaks: Uint8Array) {
  canvas.width = peaks.length * 2;
  canvas.height = 26;
  const context = canvas.getContext('2d');
  if (!context) return;
  context.fillStyle = '#92e3bb';
  const center = canvas.height / 2;
  for (const [index, peak] of peaks.entries()) {
    const height = Math.max(
      1,
      Math.round(Math.sqrt(peak / 255) * canvas.height),
    );
    context.fillRect(
      index * 2,
      center - height / 2,
      height === 1 ? 2 : 1.5,
      height,
    );
  }
  canvas.dataset.ready = '';
}

type Waveform = {
  canvas: HTMLCanvasElement | null;
  peaks?: Uint8Array;
};

type RevisionMedia = {
  abort: AbortController;
  motionImages: Map<string, HTMLImageElement[]>;
  waveforms: Map<string, Waveform>;
};

export class TimelineMedia {
  private readonly revisions = new Map<number, RevisionMedia>();

  retain(shown: number | undefined, candidate: number | undefined) {
    for (const [generation, revision] of this.revisions) {
      if (generation === shown || generation === candidate) continue;
      revision.abort.abort();
      this.revisions.delete(generation);
    }
  }

  private revision(generation: number) {
    let revision = this.revisions.get(generation);
    if (!revision) {
      revision = {
        abort: new AbortController(),
        motionImages: new Map(),
        waveforms: new Map(),
      };
      this.revisions.set(generation, revision);
    }
    return revision;
  }

  motionImages(generation: number, id: string) {
    const { motionImages } = this.revision(generation);
    const cached = motionImages.get(id);
    if (cached) return cached;
    const images = thumbnailSlots.map((slot) => {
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
      image.src = thumbnailUrl(generation, id, slot);
      return image;
    });
    motionImages.set(id, images);
    return images;
  }

  decorate(node: HTMLElement, item: Item, generation: number, width: number) {
    if (!item.hasThumbnails && !item.hasWaveform) return;
    const preview = item.hasThumbnails
      ? filmstrip(generation, item, width)
      : this.waveform(generation, item.id);
    preview.setAttribute('aria-hidden', 'true');
    node.prepend(preview);
    node.classList.add('has-preview');
  }

  private waveform(generation: number, id: string) {
    const revision = this.revision(generation);
    const canvas = document.createElement('canvas');
    canvas.className = 'clip-waveform';
    const waveform = revision.waveforms.get(id);
    if (waveform) {
      if (waveform.canvas) waveform.canvas = canvas;
      if (waveform.peaks?.length) paintWaveform(canvas, waveform.peaks);
    } else {
      const entry = { canvas };
      revision.waveforms.set(id, entry);
      void this.loadWaveform(generation, id, revision, entry);
    }
    return canvas;
  }

  private async loadWaveform(
    generation: number,
    id: string,
    revision: RevisionMedia,
    waveform: Waveform,
  ) {
    const url = 'waveform/' + generation + '/' + encodeURIComponent(id);
    const { signal } = revision.abort;
    try {
      let retryDelay = 150;
      for (;;) {
        const response = await fetch(url, { signal });
        if (response.ok) {
          const peaks = new Uint8Array(await response.arrayBuffer());
          waveform.peaks = peaks;
          const canvas = waveform.canvas;
          if (canvas?.isConnected && peaks.length) paintWaveform(canvas, peaks);
          return;
        }
        if (response.status !== 503) return;
        await new Promise<void>((resolve) =>
          window.setTimeout(resolve, retryDelay),
        );
        if (signal.aborted || !waveform.canvas?.isConnected) break;
        retryDelay = Math.min(retryDelay * 2, 1000);
      }
    } catch {
      // Let a subsequent draw try again after a transport failure.
    } finally {
      waveform.canvas = null;
    }
    revision.waveforms.delete(id);
  }
}
