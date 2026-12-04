import type { Item } from './protocol.js';

const thumbnailSlots = [0, 1, 2];
const fullFilmstripWidth = 132;

function thumbnailUrl(generation: number, id: string, slot: number) {
  return 'thumbnail/' + generation + '/' + encodeURIComponent(id) + '/' + slot;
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

type Preview<T> =
  | { state: 'ready'; value: T }
  | { state: 'missing' }
  | {
      state: 'loading';
      abort: AbortController;
      draw: number;
      paint: Set<(value: T) => void>;
    };

type RevisionMedia = {
  motionImages: Map<string, HTMLImageElement[]>;
  thumbnails: Map<string, Preview<string>>;
  waveforms: Map<string, Preview<Uint8Array>>;
};

function retryWait(delay: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = window.setTimeout(done, delay);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

export class TimelineMedia {
  private readonly revisions = new Map<number, RevisionMedia>();
  private draw = 0;

  retain(shown: number | undefined, candidate: number | undefined) {
    for (const [generation, revision] of this.revisions) {
      if (generation === shown || generation === candidate) continue;
      for (const entry of revision.thumbnails.values()) {
        if (entry.state === 'loading') entry.abort.abort();
        if (entry.state === 'ready') URL.revokeObjectURL(entry.value);
      }
      for (const entry of revision.waveforms.values())
        if (entry.state === 'loading') entry.abort.abort();
      this.revisions.delete(generation);
    }
  }

  beginDraw() {
    this.draw++;
  }

  endDraw() {
    for (const revision of this.revisions.values()) {
      for (const samples of [revision.thumbnails, revision.waveforms]) {
        for (const [url, entry] of samples) {
          if (entry.state !== 'loading' || entry.draw === this.draw) continue;
          samples.delete(url);
          entry.abort.abort();
        }
      }
    }
  }

  private revision(generation: number) {
    let revision = this.revisions.get(generation);
    if (!revision) {
      revision = {
        motionImages: new Map(),
        thumbnails: new Map(),
        waveforms: new Map(),
      };
      this.revisions.set(generation, revision);
    }
    return revision;
  }

  motionImages(generation: number, id: string) {
    const { motionImages } = this.revision(generation);
    let images = motionImages.get(id);
    if (!images) {
      images = thumbnailSlots.map(() => {
        const image = new Image();
        image.alt = '';
        image.decoding = 'async';
        image.addEventListener('load', () => (image.dataset.ready = ''), {
          once: true,
        });
        return image;
      });
      motionImages.set(id, images);
    }
    for (const [slot, image] of images.entries()) {
      image.dataset.source = thumbnailUrl(generation, id, slot);
      this.thumbnail(generation, id, slot, (url) => {
        if (image.getAttribute('src') !== url) image.src = url;
      });
    }
    return images;
  }

  decorate(node: HTMLElement, item: Item, generation: number, width: number) {
    if (!item.hasThumbnails && !item.hasWaveform) return;
    const preview = item.hasThumbnails
      ? this.filmstrip(generation, item, width)
      : this.waveform(generation, item.id);
    preview.setAttribute('aria-hidden', 'true');
    node.prepend(preview);
    node.classList.add('has-preview');
  }

  private filmstrip(generation: number, item: Item, width: number) {
    const strip = document.createElement('div');
    strip.className = 'clip-filmstrip';
    const slots =
      item.kind !== 'image' && width >= fullFilmstripWidth
        ? thumbnailSlots
        : [1];
    for (const slot of slots) {
      const tile = document.createElement('div');
      tile.className = 'clip-thumbnail';
      this.thumbnail(generation, item.id, slot, (url) => {
        tile.style.backgroundImage = 'url("' + url + '")';
      });
      strip.append(tile);
    }
    return strip;
  }

  private thumbnail(
    generation: number,
    id: string,
    slot: number,
    paint: (url: string) => void,
  ) {
    this.sample(
      this.revision(generation).thumbnails,
      thumbnailUrl(generation, id, slot),
      async (response, signal) => {
        const blob = await response.blob();
        signal.throwIfAborted();
        return URL.createObjectURL(blob);
      },
      paint,
      (value) => URL.revokeObjectURL(value),
    );
  }

  private waveform(generation: number, id: string) {
    const canvas = document.createElement('canvas');
    canvas.className = 'clip-waveform';
    this.sample(
      this.revision(generation).waveforms,
      'waveform/' + generation + '/' + encodeURIComponent(id),
      async (response) => new Uint8Array(await response.arrayBuffer()),
      (peaks) => {
        if (peaks.length) paintWaveform(canvas, peaks);
      },
    );
    return canvas;
  }

  private sample<T>(
    samples: Map<string, Preview<T>>,
    url: string,
    read: (response: Response, signal: AbortSignal) => Promise<T>,
    paint: (value: T) => void,
    dispose?: (value: T) => void,
  ) {
    const current = samples.get(url);
    if (current?.state === 'ready') paint(current.value);
    if (current?.state === 'loading') {
      if (current.draw !== this.draw) current.paint.clear();
      current.draw = this.draw;
      current.paint.add(paint);
    }
    if (current) return;
    const entry = {
      state: 'loading' as const,
      abort: new AbortController(),
      draw: this.draw,
      paint: new Set([paint]),
    };
    samples.set(url, entry);
    void this.load(samples, url, read, entry, dispose);
  }

  private async load<T>(
    samples: Map<string, Preview<T>>,
    url: string,
    read: (response: Response, signal: AbortSignal) => Promise<T>,
    entry: Extract<Preview<T>, { state: 'loading' }>,
    dispose?: (value: T) => void,
  ) {
    const { signal } = entry.abort;
    let delay = 150;
    for (let attempt = 0; attempt < 7 && !signal.aborted; attempt++) {
      let value: T;
      try {
        const response = await fetch(url, { signal });
        signal.throwIfAborted();
        if (response.ok) {
          value = await read(response, signal);
        } else {
          void response.body?.cancel().catch(() => {});
          if (response.status !== 429 && response.status < 500) {
            samples.set(url, { state: 'missing' });
            return;
          }
          throw new Error('Clip media is temporarily unavailable.');
        }
      } catch {
        if (attempt < 6) await retryWait(delay, signal);
        delay = Math.min(delay * 2, 1000);
        continue;
      }
      if (signal.aborted) {
        dispose?.(value);
        break;
      }
      samples.set(url, { state: 'ready', value });
      for (const paint of entry.paint) paint(value);
      return;
    }
    if (samples.get(url) === entry) samples.delete(url);
  }
}
