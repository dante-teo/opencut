import {
  clamp,
  clock,
  contains,
  protocol,
  seconds,
  preferredVersion,
  previewState,
  previewFailure,
  revisionLabel,
  nextPlaybackFrame,
  loopRange,
  setLoopMark,
  type LoopMarks,
  type BuildProgress,
  type Media,
  type Position,
  type Snapshot,
  type Timeline,
  type Version,
} from './protocol.js';
import { reducedMotion } from './timeline-motion.js';
import {
  adjacentBoundary,
  adjacentSelection,
  frameContext,
} from './timeline-layout.js';
import { TimelineView } from './timeline.js';

const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const picture = byId('picture');
const reference = byId<HTMLCanvasElement>('reference');
const compare = byId<HTMLButtonElement>('compare');
const statistics = byId('statistics');
const spill = byId<HTMLCanvasElement>('spill');
const light = spill.getContext('2d');
const format = byId('format');
const trackCount = byId('track-count');
const placeholder = byId('placeholder');
const status = byId('status');
const error = byId<HTMLDetailsElement>('error');
const play = byId<HTMLButtonElement>('play');
const markIn = byId<HTMLButtonElement>('mark-in');
const markOut = byId<HTMLButtonElement>('mark-out');
const clearRange = byId<HTMLButtonElement>('clear-range');
const loop = byId<HTMLButtonElement>('loop');
const copyContext = byId<HTMLButtonElement>('copy-context');
const previous = byId<HTMLButtonElement>('previous');
const next = byId<HTMLButtonElement>('next');
const volume = byId<HTMLInputElement>('volume');
const zoom = byId<HTMLInputElement>('zoom');
const connection = byId('connection');
const revision = byId('revision');
const clientId = crypto.randomUUID();
const recording = new URLSearchParams(location.search).has('record');
let recordingGeneration: number | undefined;
let recordingFrame: number | undefined;
let lastRecorded: Version | null = null;

type Display = {
  node: HTMLVideoElement | HTMLImageElement;
  media: Media;
};
type PlaybackDisplay = Display & { node: HTMLVideoElement };
type PlaybackRequest = { leadFrames: number; waitForFullMs?: number };

function isPlaybackDisplay(
  current: Display | null,
): current is PlaybackDisplay {
  return current?.node instanceof HTMLVideoElement;
}

type Lookahead = {
  owner: PlaybackDisplay;
  version: Version;
  frame: number;
  abort: AbortController;
  state:
    | { kind: 'requesting' }
    | { kind: 'buffering' | 'ready'; next: PlaybackDisplay };
};
let snapshot: Snapshot | null = null;
let shown: Version | null = null;
let display: Display | null = null;
let actual: Position | null = null;
let pausedTime: number | null = null;
let target: (Position & { loopRestart?: true; exact?: boolean }) | null = null;
let playing = false;
let looping = false;
let marks: LoopMarks = { start: null, last: null };
let rangeTimer: number | undefined;

function activeRange(model: Timeline) {
  return looping ? loopRange(marks, model) : null;
}
let message = '';
let localError = '';
type PreviewTask = {
  generation: number;
  abort: AbortController;
  frame: number;
};
let task: PreviewTask | null = null;
let requestId = 0;
let seekTimer: number | undefined;
let activeSeek = false;
let lookahead: Lookahead | null = null;
let failedLookahead: Display | null = null;
const windowRenderBudgetMs = 4500;

const timeline = new TimelineView(
  byId('timeline'),
  byId('sheet'),
  (frame, model, settled) => {
    seek(frame, model, settled);
  },
  byId('timeline-motion'),
);
let progress: BuildProgress | null = null;
function renderRevision() {
  if (recording) return;
  const text = revisionLabel(snapshot, shown, progress);
  if (revision.textContent !== text) revision.textContent = text;
  const cache = progress?.cache;
  revision.title =
    cache && cache.generation === snapshot?.generation
      ? `${cache.hits} sections reused in session · ${cache.diskHits} restored from disk · ${(cache.bytes / 1024 ** 2).toFixed(1)} MiB session media`
      : '';
}
async function monitorCache() {
  try {
    if (!snapshot) return;
    const response = await fetch('status', {
      cache: 'no-store',
      signal: AbortSignal.timeout(4000),
    });
    const state: BuildProgress | null = response.ok
      ? await response.json()
      : null;
    progress = state?.sessionId === snapshot.sessionId ? state : null;
    const cache = progress?.cache;
    timeline.cache(
      cache && cache.generation === snapshot.candidate?.generation
        ? cache
        : null,
    );
    renderRevision();
  } catch {
    progress = null;
    renderRevision();
  } finally {
    window.setTimeout(monitorCache, 750);
  }
}
if (!recording) void monitorCache();
if (recording) {
  document.body.classList.add('recording');
  zoom.value = '0';
  picture.dataset.recordViewer = clientId;
  addEventListener('opencut-record-generation', (event) => {
    const { generation, frame } = (
      event as CustomEvent<{ generation: number; frame?: number }>
    ).detail;
    recordingGeneration = generation;
    recordingFrame = frame;
    update();
  });
}
timeline.zoom(Number(zoom.value));

const controls = { 'Content-Type': 'application/json' };
async function post(endpoint: string, body: object, signal?: AbortSignal) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: controls,
    body: JSON.stringify(body),
    ...(signal && { signal }),
  });
  if (!response.ok) {
    const detail = (await response.json().catch(() => ({}))) as {
      message?: string;
    };
    throw new RequestFailure(
      response.status,
      detail.message ?? 'Live Preview could not complete this request.',
    );
  }
  return response;
}
class RequestFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const own = new Map<string, number>();
const players = Array.from({ length: 2 }, () => {
  const node = document.createElement('video');
  node.playsInline = true;
  node.preload = 'auto';
  return node;
});
const playbackListeners = new WeakMap<HTMLVideoElement, AbortController>();
let leaseRequests = Promise.resolve();
function lease(
  hold: string[] = [],
  release: string[] = [],
  reportDisplay = false,
) {
  const request = {
    protocol,
    clientId,
    generation: shown?.generation,
    hold,
    release,
    ...(reportDisplay && {
      presence: {
        displayed:
          display && actual
            ? {
                resource: display.media.resource,
                frame: actual.frame,
                selection: timeline.selection,
              }
            : null,
        empty: shown?.timeline.frameCount === 0,
      },
    }),
  };
  const pending = leaseRequests.then(() =>
    post('lease', request, AbortSignal.timeout(5000)),
  );
  leaseRequests = pending.then(
    () => {},
    () => {},
  );
  return pending;
}
function retain(media: Media) {
  own.set(media.resource, (own.get(media.resource) ?? 0) + 1);
}
function release(media: Media) {
  const remaining = (own.get(media.resource) ?? 1) - 1;
  if (remaining) own.set(media.resource, remaining);
  else {
    own.delete(media.resource);
    void lease([], [media.resource]).catch(() => {});
  }
}
async function sendPresence() {
  try {
    await lease([...own.keys()], [], true);
  } catch (cause) {
    if (!(cause instanceof RequestFailure) || cause.status !== 410) return;
    clearFrames();
    releaseScrub();
    const current = display;
    try {
      await lease(current ? [current.media.resource] : [], [], true);
    } catch (cause) {
      if (
        !(cause instanceof RequestFailure) ||
        cause.status !== 410 ||
        !current ||
        display !== current
      )
        return;
      display = null;
      light?.clearRect(0, 0, spill.width, spill.height);
      clearLookahead();
      dispose(current);
      target ??= actual;
      localError = '';
      update();
    }
  }
}
function acknowledgeDisplay(version: Version) {
  if (recording) {
    if (lastRecorded?.generation === version.baseGeneration)
      timeline.enqueue(lastRecorded.timeline, version);
    lastRecorded = version;
    picture.dataset.recordGeneration = String(version.generation);
    picture.dataset.recordTime = String(
      performance.timeOrigin + performance.now(),
    );
  }
  sendPresence();
}
setInterval(sendPresence, 5_000);
addEventListener('pagehide', (event) => {
  if (!event.persisted)
    navigator.sendBeacon(
      'lease',
      new Blob(
        [
          JSON.stringify({
            protocol,
            clientId,
            close: true,
          }),
        ],
        { type: 'application/json' },
      ),
    );
});
addEventListener('pageshow', sendPresence);

let waitTimer: number | undefined;
let waitMessage = '';

function showStatus(text: string) {
  if (text === waitMessage) return;
  clearInterval(waitTimer);
  waitMessage = text;
  status.textContent = text;
  if (!text.startsWith('Buffering…')) return;
  const waitStarted = performance.now();
  waitTimer = window.setInterval(() => {
    status.textContent =
      text + ' · ' + Math.round(performance.now() - waitStarted) + ' ms';
  }, 500);
}

function buffering(
  frame: number,
  stage: 'preview request' | 'browser loading' | 'player waiting',
) {
  return `Buffering… ${stage} · frame ${frame}`;
}

function syncReference(requested = !reference.hidden) {
  const ready = !!shown && !!actual && !!display && !activeSeek && !target;
  compare.disabled = playing || !ready;
  const visible = requested && !compare.hidden && !compare.disabled;
  reference.hidden = !visible;
  compare.setAttribute('aria-pressed', String(visible));
  copyContext.disabled = visible || !ready;
}

function pinFrame() {
  if (!compare.hidden) {
    compare.hidden = true;
    syncReference();
    reference.width = reference.height = 0;
    return;
  }
  if (compare.disabled || !display || !shown || !actual) return;
  const { node, media } = display;
  reference.width = media.width;
  reference.height = media.height;
  const context = reference.getContext('2d');
  if (!context) return;
  context.drawImage(node, 0, 0, media.width, media.height);
  compare.textContent = 'Pin v' + shown.generation + ' · F' + actual.frame;
  compare.hidden = false;
}

function jumpToChange() {
  if (!shown || !shown.timeline.frameCount || shown.baseGeneration === null)
    return;
  const model = shown.timeline;
  let first = Infinity;
  for (const { before, after } of shown.diff.items)
    first = Math.min(first, after?.start ?? before?.start ?? Infinity);
  if (!Number.isFinite(first)) return;
  jumpTo(first, model);
}

let statsVideo: HTMLVideoElement | null = null;
let statsTimer: number | undefined;

function syncStatistics() {
  const video =
    !statistics.hidden && playing && isPlaybackDisplay(display)
      ? display.node
      : null;
  if (!video && !statistics.hidden)
    statistics.textContent = playing ? 'Measuring…' : 'Paused';
  if (video === statsVideo) return;
  clearInterval(statsTimer);
  statsVideo = video;
  if (!video) return;
  if (typeof video.getVideoPlaybackQuality !== 'function') {
    statistics.textContent = 'Playback stats unavailable';
    return;
  }
  statistics.textContent = 'Measuring…';
  let sample = video.getVideoPlaybackQuality();
  statsTimer = window.setInterval(() => {
    const next = video.getVideoPlaybackQuality();
    const elapsed = next.creationTime - sample.creationTime;
    const dropped = next.droppedVideoFrames - sample.droppedVideoFrames;
    const shownFrames =
      next.totalVideoFrames - sample.totalVideoFrames - dropped;
    if (elapsed > 0 && shownFrames >= 0 && dropped >= 0)
      statistics.textContent =
        ((1000 * shownFrames) / elapsed).toFixed(1) +
        ' fps · ' +
        dropped +
        ' dropped';
    sample = next;
  }, 1000);
}

function renderState() {
  syncReference();
  syncStatistics();
  renderRevision();
  const view = previewState({
    snapshot,
    shown,
    recording,
    playing,
    localError,
    message,
  });
  const { model, pending, diagnostics, canPlay } = view;
  timeline.show(shown, pending);
  byId('project').textContent = model?.name ?? 'Live Preview';
  if (model) {
    const { width, height, frameRate } = model;
    const fps = Number(
      (frameRate.numerator / frameRate.denominator).toFixed(3),
    );
    format.textContent = `${width} × ${height}  ·  ${fps} fps`;
  } else format.textContent = '';
  const tracks = model?.tracks.length ?? 0;
  trackCount.textContent = `${tracks} ${tracks === 1 ? 'track' : 'tracks'}`;
  picture.dataset.pending = String(view.updating);
  play.disabled = !canPlay;
  loop.disabled = !canPlay;
  markIn.disabled = markOut.disabled = !canPlay || !actual || !!target;
  const range = shown && loopRange(marks, shown.timeline);
  clearRange.hidden = !range;
  if (range) {
    const label = 'F' + range.start + '–' + (range.end - 1);
    clearRange.textContent = (looping ? 'Loop ' : 'Range ') + label + ' ×';
    clearRange.setAttribute('aria-label', 'Clear loop marks ' + label);
  }
  loop.setAttribute('aria-pressed', String(looping));
  previous.disabled = !canPlay;
  next.disabled = !canPlay;
  play.textContent = playing ? 'Ⅱ' : '▶';
  play.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  if (!diagnostics) error.open = false;
  byId('diagnostics').textContent = diagnostics;
  error.hidden = !diagnostics;
  showStatus(view.status);
  placeholder.hidden = display !== null;
  placeholder.textContent = view.placeholder;
  if (model) renderPosition(model);
  else timeline.move(actual, target);
}

function renderPosition(model: Timeline) {
  const frame = clamp(actual, model);
  const stamp = clock(seconds(frame, model.frameRate));
  const duration = clock(seconds(model.frameCount, model.frameRate));
  const time = byId('time');
  const suffix = model.frameCount ? ' · F' + frame : '';
  const label = stamp + ' / ' + duration + suffix;
  if (time.textContent !== label) time.textContent = label;
  timeline.move(actual, target, playing && !target);
}

function preferred() {
  return preferredVersion(snapshot, shown, recording, recordingGeneration);
}

function invalidateTask() {
  clearLookahead();
  task?.abort.abort();
  task = null;
}

function update() {
  const version = preferred();
  if (scrub && (!version || !canScrub(version))) releaseScrub();
  else if (scrub && version?.generation !== shown?.generation) hideScrub();
  if (task && task.generation !== version?.generation) invalidateTask();
  if (lookahead && lookahead.version.generation !== version?.generation)
    clearLookahead();
  renderState();
  if (!version?.revision || task || activeSeek || localError) return;
  if (
    recordingFrame !== undefined &&
    version.generation === recordingGeneration &&
    shown?.generation !== version.generation
  )
    target = { frame: recordingFrame, rate: version.timeline.frameRate };
  if (
    shown?.generation !== version.generation &&
    shown?.revision === version.revision &&
    !target
  ) {
    shown = version;
    if (display) display.node.dataset.generation = String(version.generation);
    renderState();
    acknowledgeDisplay(version);
  }
  const current = isPlaybackDisplay(display) ? display.node : null;
  if (shown?.generation === version.generation && !target) {
    if (!playing && (!current || snapshot?.review)) return;
    if (playing && current && !current.paused) return;
    if (playing && current?.ended && lookahead?.owner === display) return;
  }
  clearLookahead();
  const abort = new AbortController();
  const currentTask = {
    generation: version.generation,
    abort,
    frame: targetFrame(version),
  };
  task = currentTask;
  void prepare(version, currentTask)
    .catch((cause: unknown) => {
      if (abort.signal.aborted) return;
      if (
        cause instanceof RequestFailure &&
        [409, 410, 503].includes(cause.status)
      ) {
        window.setTimeout(update, 160);
        return;
      }
      localError = previewFailure(
        version,
        currentTask.frame,
        cause instanceof Error ? cause.message : String(cause),
      );
      playing = false;
      stopAtCurrentFrame();
      message = '';
      error.open = true;
      renderState();
    })
    .finally(() => {
      if (task?.abort !== abort) return;
      task = null;
      if (isPlaybackDisplay(display) && !display.node.paused)
        prepareNextWindow(display.node);
    });
}

function mediaPath(resource: string) {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(resource))
    throw new Error('Invalid preview resource.');
  return 'media/' + resource;
}

function matchesVersion(media: Media, version: Version) {
  return (
    media.sessionId === snapshot?.sessionId &&
    media.generation === version.generation &&
    media.revision === version.revision
  );
}

async function request(
  version: Version,
  frame: number,
  kind: 'frame' | 'window',
  signal: AbortSignal,
  playback?: PlaybackRequest,
) {
  const id = ++requestId;
  const response = await post(
    'preview',
    {
      protocol,
      clientId,
      requestId: id,
      generation: version.generation,
      kind,
      frame,
      ...playback,
    },
    signal,
  );
  const media = (await response.json()) as Media;
  retain(media);
  if (
    signal.aborted ||
    id !== requestId ||
    media.protocol !== protocol ||
    media.requestId !== id ||
    !matchesVersion(media, version) ||
    !contains(media, frame)
  ) {
    release(media);
    signal.throwIfAborted();
    throw new RequestFailure(409, 'Preview request was superseded.');
  }
  return media;
}

function frameAtTime(time: number, { frameRate, frameCount }: Timeline) {
  const frame = Math.floor(time / seconds(1, frameRate));
  return Math.max(0, Math.min(frame, frameCount - 1));
}

function resumeTime(timeline: Timeline) {
  return !target &&
    pausedTime !== null &&
    pausedTime < seconds(timeline.frameCount, timeline.frameRate)
    ? pausedTime
    : null;
}

function targetFrame({ timeline }: Version) {
  const time = resumeTime(timeline);
  return time === null
    ? clamp(target ?? actual, timeline)
    : frameAtTime(time, timeline);
}

function dispose(current: Display | null) {
  if (!current) return;
  if (isPlaybackDisplay(current)) {
    playbackListeners.get(current.node)?.abort();
    current.node.pause();
    current.node.removeAttribute('src');
    current.node.load();
  } else current.node.removeAttribute('src');
  current.node.remove();
  release(current.media);
}

const recentFrames = new Map<number, Display>();
const maxFramePixels = 6 * 1024 * 1024;

function clearFrames() {
  for (const entry of recentFrames.values()) dispose(entry);
  recentFrames.clear();
}

function parkFrame(entry: Display) {
  entry.node.remove();
  recentFrames.set(entry.media.start, entry);
  let pixels = 0;
  for (const { media } of recentFrames.values())
    pixels += media.width * media.height;
  for (const [frame, oldest] of recentFrames) {
    if (recentFrames.size <= 4 && pixels <= maxFramePixels && own.size <= 5)
      break;
    recentFrames.delete(frame);
    pixels -= oldest.media.width * oldest.media.height;
    dispose(oldest);
  }
}

function takeFrame(version: Version, frame: number) {
  if (
    !display ||
    isPlaybackDisplay(display) ||
    !matchesVersion(display.media, version)
  )
    return;
  if (display.media.start === frame) return display;
  const cached = recentFrames.get(frame);
  if (cached) {
    recentFrames.delete(frame);
    stage(cached.node);
  }
  return cached;
}

function retireDisplay(
  previous: Display | null,
  next: Display | null,
  version: Version,
) {
  if (previous === next) return;
  if (
    previous &&
    next &&
    !isPlaybackDisplay(previous) &&
    !isPlaybackDisplay(next) &&
    matchesVersion(previous.media, version)
  ) {
    parkFrame(previous);
    return;
  }
  clearFrames();
  if (
    previous?.media.revision !== version.revision &&
    !playing &&
    !recording &&
    !reducedMotion.matches &&
    previous?.node instanceof HTMLImageElement &&
    next?.node instanceof HTMLImageElement
  ) {
    delete previous.node.dataset.generation;
    void next.node
      .animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: 160,
        easing: 'ease-out',
      })
      .finished.then(
        () => dispose(previous),
        () => dispose(previous),
      );
  } else dispose(previous);
}

function commit(
  version: Version,
  frame: number,
  next: Display | null,
  dragging = false,
) {
  reference.hidden = true;
  const previous = display;
  display = next;
  failedLookahead = null;
  shown = version;
  actual = version.timeline.frameCount
    ? { frame, rate: version.timeline.frameRate }
    : null;
  if (isPlaybackDisplay(next) || !actual) pausedTime = null;
  if (!dragging) target = null;
  message = '';
  if (next?.media.kind === 'window') {
    watched.delete(next.media.resource);
    watched.set(next.media.resource, next.media);
    if (watched.size > 192) watched.delete(watched.keys().next().value!);
  }
  if (next) {
    next.node.dataset.generation = String(version.generation);
    next.node.dataset.frame = String(frame);
    next.node.dataset.kind = next.media.kind;
    next.node.dataset.start = String(next.media.start);
    next.node.dataset.end = String(next.media.end);
    delete next.node.dataset.staged;
  }
  if (next?.node instanceof HTMLImageElement && next.node.naturalWidth)
    light?.drawImage(next.node, 0, 0, spill.width, spill.height);
  else if (!next || previous?.media.revision !== version.revision)
    light?.clearRect(0, 0, spill.width, spill.height);
  retireDisplay(previous, next, version);
  renderState();
  acknowledgeDisplay(version);
}

function stage<T extends HTMLVideoElement | HTMLImageElement>(node: T) {
  delete node.dataset.generation;
  delete node.dataset.frame;
  delete node.dataset.kind;
  delete node.dataset.start;
  delete node.dataset.end;
  node.dataset.staged = '';
  picture.append(node);
  return node;
}

function waitFor(
  node: HTMLImageElement | HTMLVideoElement,
  events: string[],
  ready: () => boolean,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (ready()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const listeners = new AbortController();
    const finish = (error?: unknown) => {
      listeners.abort();
      if (error) reject(error);
      else resolve();
    };
    const options = { signal: listeners.signal };
    const check = () => {
      if (ready()) finish();
    };
    node.addEventListener(
      'error',
      () => finish(new Error('The browser could not open the preview media.')),
      options,
    );
    signal.addEventListener('abort', () => finish(signal.reason), options);
    for (const name of events) node.addEventListener(name, check, options);
    check();
  });
}

async function showFrame(
  version: Version,
  frame: number,
  signal: AbortSignal,
  dragging = false,
) {
  const cached = takeFrame(version, frame);
  if (cached) return commit(version, frame, cached, dragging);
  const media = await request(version, frame, 'frame', signal);
  const image = stage(new Image());
  image.alt = '';
  const next = { node: image, media };
  let committed = false;
  try {
    const ready = waitFor(
      image,
      ['load'],
      () => image.complete && image.naturalWidth > 0,
      AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    );
    image.src = mediaPath(media.resource);
    await ready;
    if (image.decode) await image.decode();
    signal.throwIfAborted();
    const transient = dragging && task?.abort.signal !== signal;
    if (
      transient &&
      (!activeSeek || preferred()?.generation !== version.generation || !target)
    )
      return;
    commit(version, frame, next, transient);
    committed = true;
  } finally {
    if (!committed) dispose(next);
  }
}

async function buffer(
  node: HTMLVideoElement,
  time: number,
  signal: AbortSignal,
  exact = false,
) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  await waitFor(node, ['loadedmetadata'], () => node.readyState >= 1, timeout);
  if (Math.abs(node.currentTime - time) > (exact ? 0 : 0.001))
    node.currentTime = time;
  await waitFor(
    node,
    ['seeked', 'loadeddata', 'canplay', 'progress'],
    () => {
      if (node.seeking || node.readyState < 2) return false;
      for (let index = 0; index < node.buffered.length; index++)
        if (
          node.buffered.start(index) <= time &&
          node.buffered.end(index) >=
            Math.min(time + 0.1, node.duration - 0.001)
        )
          return true;
      return false;
    },
    timeout,
  );
}

let scrub: (PlaybackDisplay & { key: string | undefined }) | null = null;
function canScrub(version: Version) {
  return (
    scrub &&
    scrub.media.sessionId === snapshot?.sessionId &&
    (scrub.media.revision === version.revision ||
      (scrub.key && scrub.key === version.timeline.scrubKey))
  );
}
const watched = new Map<string, Media>();
let scrubLease: string | undefined;
let scrubTimeout: number | undefined;
function releaseScrub() {
  clearTimeout(scrubTimeout);
  const old = scrub;
  scrub = null;
  if (!old) return;
  old.node.onseeked = null;
  old.node.onerror = null;
  delete old.node.dataset.scrub;
  dispose(old);
}
function hideScrub() {
  if (!scrub) return;
  scrub.node.dataset.staged = '';
  delete scrub.node.dataset.scrub;
  clearTimeout(scrubTimeout);
  scrubTimeout = window.setTimeout(releaseScrub, 3000);
}
function scrubMedia(version: Version, frame: number) {
  if (isPlaybackDisplay(display) && contains(display.media, frame))
    return display.media;
  if (scrub && contains(scrub.media, frame)) return scrub.media;
  if (version.full) return version.full;
  let latest: Media | undefined;
  for (const entry of watched.values()) {
    if (contains(entry, frame) && matchesVersion(entry, version))
      latest = entry;
  }
  return latest;
}

let dragRequest: PreviewTask | undefined;

function stopDragRequest() {
  dragRequest?.abort.abort();
  dragRequest = undefined;
}

function requestDragFrame(version: Version, frame: number) {
  if (
    dragRequest ||
    snapshot?.review ||
    task ||
    (display?.media.kind === 'frame' && display.media.start === frame)
  )
    return;
  const current = {
    generation: version.generation,
    frame,
    abort: new AbortController(),
  };
  dragRequest = current;
  void showFrame(version, frame, current.abort.signal, true)
    .catch(() => {})
    .finally(() => {
      if (task === current) {
        task = null;
        if (target) update();
        return;
      }
      if (dragRequest !== current) return;
      dragRequest = undefined;
      if (activeSeek && target && clamp(target, version.timeline) !== frame)
        previewDrag();
    });
}

function settleSeek() {
  activeSeek = false;
  hideScrub();
  const version = preferred();
  if (
    !playing &&
    version &&
    dragRequest?.generation === version.generation &&
    target &&
    dragRequest.frame === clamp(target, version.timeline)
  ) {
    task = dragRequest;
    dragRequest = undefined;
  } else stopDragRequest();
  update();
}

function previewDrag() {
  const version = preferred();
  if (
    !activeSeek ||
    !shown ||
    !target ||
    recording ||
    version?.generation !== shown.generation
  )
    return;
  const frame = clamp(target, shown.timeline);
  const media = scrubMedia(version, frame);
  const valid =
    media &&
    (media === scrub?.media ? canScrub(shown) : matchesVersion(media, shown));
  if (!media || !valid || !contains(media, frame)) {
    hideScrub();
    requestDragFrame(version, frame);
    return;
  }
  stopDragRequest();
  if (scrub && scrub.media.resource !== media.resource) releaseScrub();
  if (!scrub) {
    if (scrubLease) return;
    scrubLease = media.resource;
    void lease([media.resource])
      .then(() => {
        retain(media);
        if (
          !activeSeek ||
          !shown ||
          !matchesVersion(media, shown) ||
          preferred()?.generation !== shown.generation ||
          task ||
          lookahead
        ) {
          release(media);
          return;
        }
        scrub = { ...stagePlayback(media), key: shown.timeline.scrubKey };
        const { node } = scrub;
        node.onerror = releaseScrub;
        node.onseeked = () => {
          if (
            !activeSeek ||
            scrub?.node !== node ||
            !target ||
            !shown ||
            preferred()?.generation !== shown.generation
          )
            return;
          const wanted = clamp(target, shown.timeline);
          if (!contains(media, wanted)) return;
          delete node.dataset.staged;
          node.dataset.scrub = String(wanted);
          previewDrag();
        };
        previewDrag();
      })
      .catch((cause) => {
        if (cause instanceof RequestFailure && cause.status === 410)
          watched.delete(media.resource);
      })
      .finally(() => {
        scrubLease = undefined;
      });
    return;
  }
  const node = scrub.node;
  clearTimeout(scrubTimeout);
  if (node.seeking) return;
  const time = Math.min(
    Number.isFinite(node.duration)
      ? Math.max(0, node.duration - 0.001)
      : Infinity,
    seconds(frame - media.start + 0.25, shown.timeline.frameRate),
  );
  if (Math.abs(node.currentTime - time) > 0.00001) node.currentTime = time;
  else if (node.readyState >= 2) {
    delete node.dataset.staged;
    node.dataset.scrub = String(frame);
  }
}

function stagePlayback(media: Media): PlaybackDisplay {
  if (
    scrub?.media.resource === media.resource &&
    scrub.media.revision === media.revision
  ) {
    const { node } = scrub;
    hideScrub();
    clearTimeout(scrubTimeout);
    node.onseeked = node.onerror = null;
    release(scrub.media);
    scrub = null;
    return { node: stage(node), media };
  }
  releaseScrub();
  const path = mediaPath(media.resource);
  const node = stage(players.find((player) => player !== display?.node)!);
  node.muted = true;
  node.loop = false;
  node.src = path;
  return { media, node };
}

function syncVideoLoop() {
  if (isPlaybackDisplay(display))
    display.node.loop =
      looping &&
      !!shown &&
      !activeRange(shown.timeline) &&
      display.media.start === 0 &&
      display.media.end === shown?.timeline.frameCount;
}

function scheduleRangeEnd() {
  clearTimeout(rangeTimer);
  if (!shown || !playing || target || !isPlaybackDisplay(display)) return;
  const model = shown.timeline;
  const range = activeRange(model);
  const { node, media } = display;
  if (!range || node.paused || node.seeking || node.playbackRate <= 0) return;
  const time = seconds(media.start, model.frameRate) + node.currentTime;
  if (
    time < seconds(range.start, model.frameRate) - 0.00001 ||
    time >= seconds(range.end, model.frameRate) - 0.00001
  ) {
    if (contains(media, range.start)) {
      node.currentTime = seconds(range.start - media.start, model.frameRate);
    } else {
      seek(range.start, model, true);
    }
    return;
  }
  if (range.end < media.end) {
    const remaining = seconds(range.end, model.frameRate) - time;
    rangeTimer = window.setTimeout(
      scheduleRangeEnd,
      Math.max(4, (remaining * 1000) / node.playbackRate),
    );
  }
}

async function startPlayback(video: HTMLVideoElement, signal?: AbortSignal) {
  video.volume = Number(volume.value);
  video.muted = video.volume === 0;
  syncVideoLoop();
  watchPlayback(video);
  try {
    await video.play();
  } catch (cause) {
    if (signal?.aborted || display?.node !== video || !playing) return;
    playing = false;
    message =
      cause instanceof DOMException && cause.name === 'NotAllowedError'
        ? 'Press Play to resume.'
        : 'Playback paused.';
    renderState();
  }
}

function clearLookahead() {
  const current = lookahead;
  lookahead = null;
  if (!current) return;
  current.abort.abort();
  if (current.state.kind !== 'requesting') dispose(current.state.next);
}

function nextWindow(media: Media, version: Version) {
  return nextPlaybackFrame(
    media,
    version.timeline,
    looping,
    activeRange(version.timeline),
  );
}

function promoteLookahead(current: Lookahead) {
  const { owner, version, frame } = current;
  if (
    lookahead !== current ||
    current.state.kind !== 'ready' ||
    !owner.node.ended ||
    !playing ||
    target ||
    display !== owner ||
    preferred()?.generation !== version.generation ||
    nextWindow(owner.media, version) !== frame
  )
    return false;
  lookahead = null;
  const { next } = current.state;
  commit(version, frame, next);
  void startPlayback(next.node);
  return true;
}

function prepareNextWindow(video: HTMLVideoElement) {
  const owner = display;
  const version = shown;
  if (
    !version ||
    !playing ||
    target ||
    task ||
    lookahead ||
    activeSeek ||
    !isPlaybackDisplay(owner) ||
    owner.node !== video ||
    owner === failedLookahead ||
    preferred()?.generation !== version.generation ||
    owner.node.loop
  )
    return;
  const frame = nextWindow(owner.media, version);
  if (frame === null) return;
  const { frameRate } = version.timeline;
  const current: Lookahead = {
    owner,
    version,
    frame,
    abort: new AbortController(),
    state: { kind: 'requesting' },
  };
  const remainingSeconds =
    seconds(owner.media.end - owner.media.start, frameRate) - video.currentTime;
  lookahead = current;
  void loadNextWindow(current, {
    leadFrames:
      frame === 0
        ? 0
        : Math.max(0, Math.ceil(remainingSeconds / seconds(1, frameRate))),
    waitForFullMs: Math.max(
      0,
      Math.floor(remainingSeconds * 1000) - windowRenderBudgetMs,
    ),
  });
}

async function loadNextWindow(current: Lookahead, playback: PlaybackRequest) {
  const { owner, version, frame } = current;
  const { frameRate } = version.timeline;
  const signal = current.abort.signal;
  try {
    const next = await choosePlayback(version, frame, signal, playback);
    if (current !== lookahead) {
      release(next);
      return;
    }
    const staged = stagePlayback(next);
    current.state = { kind: 'buffering', next: staged };
    if (display === owner && owner.node.ended && playing && !target) {
      message = buffering(frame, 'browser loading');
      renderState();
    }
    await buffer(staged.node, seconds(frame - next.start, frameRate), signal);
    signal.throwIfAborted();
    current.state = { kind: 'ready', next: staged };
    promoteLookahead(current);
  } catch {
    if (current !== lookahead) return;
    clearLookahead();
    failedLookahead = owner;
    if (display === owner && owner.node.ended) advancePlayback(owner.node);
  }
}

function stopAtCurrentFrame() {
  if (isPlaybackDisplay(display)) display.node.pause();
}

async function choosePlayback(
  version: Version,
  frame: number,
  signal: AbortSignal,
  playback: PlaybackRequest = { leadFrames: 0 },
) {
  const current =
    snapshot?.candidate?.generation === version.generation
      ? snapshot.candidate
      : snapshot?.lastGood?.generation === version.generation
        ? snapshot.lastGood
        : version;
  const full = current?.full;
  if (full && contains(full, frame)) {
    try {
      await lease([full.resource]);
      retain(full);
      if (signal.aborted) {
        release(full);
        signal.throwIfAborted();
      }
      return full;
    } catch (cause) {
      if (!(cause instanceof RequestFailure) || cause.status !== 410)
        throw cause;
    }
  }
  if (snapshot?.review)
    throw new Error('The prepared review expired. Retry to rebuild it.');
  return request(version, frame, 'window', signal, playback);
}

async function showReview(version: Version, operation: PreviewTask) {
  const {
    frame,
    abort: { signal },
  } = operation;
  const rate = version.timeline.frameRate;
  const time = resumeTime(version.timeline) ?? seconds(frame, rate);
  const current =
    isPlaybackDisplay(display) && matchesVersion(display.media, version)
      ? display
      : null;
  const next =
    current ?? stagePlayback(await choosePlayback(version, frame, signal));
  let committed = false;
  try {
    await buffer(next.node, time, signal, true);
    signal.throwIfAborted();
    let position = frame;
    if (!current && playing && !target && isPlaybackDisplay(display) && shown) {
      const { node, media } = display;
      node.pause();
      const clock =
        seconds(media.start, shown.timeline.frameRate) + node.currentTime;
      position = frameAtTime(clock, version.timeline);
      const seekTime =
        clock < seconds(version.timeline.frameCount, rate)
          ? clock
          : seconds(position, rate);
      operation.frame = position;
      if (seekTime !== time) await buffer(next.node, seekTime, signal, true);
      signal.throwIfAborted();
    }
    commit(version, position, next);
    committed = true;
    if (playing) await startPlayback(next.node, signal);
  } finally {
    if (!committed && !current) dispose(next);
  }
}

async function showPlayback(version: Version, operation: PreviewTask) {
  const { signal } = operation.abort;
  const rate = version.timeline.frameRate;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const frame = operation.frame;
    if (attempt >= 1 || !isPlaybackDisplay(display) || display.node.paused) {
      stopAtCurrentFrame();
      message = buffering(frame, 'preview request');
      renderState();
    }
    const media = await choosePlayback(version, frame, signal);
    const next = stagePlayback(media);
    if (!isPlaybackDisplay(display) || display.node.paused) {
      message = buffering(frame, 'browser loading');
      renderState();
    }
    const resume = resumeTime(version.timeline);
    const offset = (at: number) =>
      resume === null
        ? seconds(at - media.start + (at > media.start ? 0.25 : 0), rate)
        : Math.max(0, resume - seconds(media.start, rate));
    let ownsStaging = true;
    const clearStaging = () => {
      if (!ownsStaging) return;
      ownsStaging = false;
      dispose(next);
    };
    signal.addEventListener('abort', clearStaging, { once: true });
    try {
      await buffer(next.node, offset(frame), signal, resume !== null);
      const latest = targetFrame(version);
      operation.frame = latest;
      if (!contains(media, latest)) continue;
      stopAtCurrentFrame();
      if (latest !== frame)
        await buffer(next.node, offset(latest), signal, resume !== null);
      signal.throwIfAborted();
      commit(version, latest, next);
      ownsStaging = false;
      await startPlayback(next.node, signal);
      return;
    } finally {
      signal.removeEventListener('abort', clearStaging);
      clearStaging();
    }
  }
}

async function prepare(version: Version, operation: PreviewTask) {
  const { signal } = operation.abort;
  if (!version.timeline.frameCount) {
    playing = false;
    commit(version, 0, null);
    return;
  }
  if (snapshot?.review && (playing || !target?.exact))
    await showReview(version, operation);
  else if (playing) await showPlayback(version, operation);
  else await showFrame(version, operation.frame, signal);
  if (preferred()?.generation !== version.generation && !signal.aborted)
    queueMicrotask(() => {
      window.setTimeout(update, 0);
    });
}

function advancePlayback(video: HTMLVideoElement) {
  if (!shown || display?.node !== video || !playing || target) return;
  const { media } = display;
  const { frameRate: rate } = shown.timeline;
  actual = { frame: media.end - 1, rate };
  const frame = nextWindow(media, shown);
  const range = activeRange(shown.timeline);
  if (frame === null && range) {
    seek(range.start, shown.timeline, true);
    return;
  }
  if (frame !== null && lookahead?.owner === display) {
    if (!promoteLookahead(lookahead)) {
      message = buffering(
        frame,
        lookahead.state.kind === 'requesting'
          ? 'preview request'
          : 'browser loading',
      );
      renderState();
    }
    return;
  }
  playing = frame !== null;
  target =
    frame === null
      ? null
      : { frame, rate, ...(frame === 0 && { loopRestart: true }) };
  message = frame !== null ? buffering(frame, 'preview request') : '';
  invalidateTask();
  update();
}

function watchPlayback(video: HTMLVideoElement) {
  playbackListeners.get(video)?.abort();
  const lifetime = new AbortController();
  playbackListeners.set(video, lifetime);
  const options = { signal: lifetime.signal };
  let lastReport = 0;
  const position = (mediaTime: number) => {
    if (!shown || display?.node !== video || video.paused) return;
    const { media } = display;
    const model = shown.timeline;
    const rate = model.frameRate;
    const frame = Math.min(
      media.end - 1,
      media.start +
        Math.floor((mediaTime * rate.numerator) / rate.denominator + 0.02),
    );
    if (actual?.frame !== frame) {
      actual = { frame, rate };
      video.dataset.frame = String(frame);
      renderPosition(model);
      if (performance.now() - lastReport >= 250) {
        lastReport = performance.now();
        sendPresence();
      }
    }
    if (!lookahead && !task) prepareNextWindow(video);
  };
  if (typeof video.requestVideoFrameCallback === 'function') {
    let callback: number;
    const frame: VideoFrameRequestCallback = (_, metadata) => {
      if (display?.node !== video) return;
      position(metadata.mediaTime);
      callback = video.requestVideoFrameCallback(frame);
    };
    callback = video.requestVideoFrameCallback(frame);
    lifetime.signal.addEventListener(
      'abort',
      () => video.cancelVideoFrameCallback(callback),
      { once: true },
    );
  } else
    video.addEventListener(
      'timeupdate',
      () => position(video.currentTime),
      options,
    );
  let loopWait: number | undefined;
  const cancelLoopWait = () => clearTimeout(loopWait);
  lifetime.signal.addEventListener('abort', cancelLoopWait, { once: true });
  function showWait() {
    if (display?.node !== video || !playing || video.paused || target) return;
    message = buffering(actual?.frame ?? display.media.start, 'player waiting');
    renderState();
  }
  video.addEventListener(
    'waiting',
    () => {
      cancelLoopWait();
      if (video.loop && video.currentTime < 0.25)
        loopWait = window.setTimeout(showWait, 120);
      else showWait();
    },
    options,
  );
  video.addEventListener(
    'playing',
    () => {
      cancelLoopWait();
      if (display?.node !== video) return;
      message = '';
      renderState();
      prepareNextWindow(video);
    },
    options,
  );
  for (const event of ['playing', 'seeked', 'ratechange'])
    video.addEventListener(event, scheduleRangeEnd, options);
  video.addEventListener('ended', () => advancePlayback(video), options);
  video.addEventListener(
    'error',
    () => {
      if (display?.node !== video) return;
      localError = 'The browser lost the current playback file.';
      renderState();
    },
    options,
  );
}

function seek(frame: number, model: Timeline, settled: boolean, exact = false) {
  if (!model.frameCount || (snapshot?.review && !shown?.full)) return;
  const clamped = Math.max(0, Math.min(model.frameCount - 1, frame));
  target = { frame: clamped, rate: model.frameRate, exact };
  pausedTime = null;
  activeSeek = !settled;
  message = '';
  localError = '';
  invalidateTask();
  stopAtCurrentFrame();
  clearTimeout(seekTimer);
  if (settled) settleSeek();
  else {
    previewDrag();
    renderState();
    seekTimer = window.setTimeout(settleSeek, 85);
  }
}

function toggle() {
  const model = shown?.timeline ?? preferred()?.timeline;
  if (!model?.frameCount) return;
  const range = activeRange(model);
  const frame = clamp(target ?? actual, model);
  if (!playing && range && (frame < range.start || frame >= range.end - 1)) {
    pausedTime = null;
    target = { frame: range.start, rate: model.frameRate };
  }
  const resumeExisting =
    !playing &&
    !target &&
    shown?.generation === preferred()?.generation &&
    isPlaybackDisplay(display) &&
    contains(display.media, clamp(actual, model)) &&
    !display.node.ended;
  playing = !playing;
  message = '';
  localError = '';
  if (!playing) {
    stopAtCurrentFrame();
    if (!target && shown && isPlaybackDisplay(display)) {
      const { frameRate: rate } = shown.timeline;
      const { media, node } = display;
      pausedTime = Math.min(
        seconds(media.end, rate),
        seconds(media.start, rate) + node.currentTime,
      );
      actual = { frame: frameAtTime(pausedTime, shown.timeline), rate };
    }
  }
  invalidateTask();
  if (playing) {
    for (const player of players) {
      if (player === display?.node) continue;
      void player.play().catch(() => {});
      player.pause();
    }
  }
  if (resumeExisting && isPlaybackDisplay(display)) {
    pausedTime = null;
    void startPlayback(display.node);
    renderState();
    return;
  }
  if (
    playing &&
    !target &&
    resumeTime(model) === null &&
    clamp(actual, model) >= model.frameCount - 1
  )
    target = { frame: 0, rate: model.frameRate };
  update();
}

function step(delta: -1 | 1, boundary = false) {
  const model = shown?.timeline ?? preferred()?.timeline;
  if (!model) return;
  const current = clamp(target ?? actual, model);
  const frame = boundary
    ? adjacentBoundary(model, current, delta)
    : current + delta;
  jumpTo(frame, model);
}

function jumpTo(frame: number, model: Timeline) {
  if (!model.frameCount || (snapshot?.review && !shown?.full)) return;
  playing = false;
  const destination = Math.max(0, Math.min(model.frameCount - 1, frame));
  timeline.reveal(destination, model);
  seek(destination, model, true, true);
}

function markRange(edge: keyof LoopMarks | null) {
  if (!edge) marks = { start: null, last: null };
  else if (actual) marks = setLoopMark(marks, edge, actual);
  if (looping) refreshLoop();
  else renderState();
}

function toggleLoop() {
  looping = !looping;
  refreshLoop();
}

function refreshLoop() {
  if (
    lookahead &&
    nextWindow(lookahead.owner.media, lookahead.version) !== lookahead.frame
  )
    clearLookahead();
  syncVideoLoop();
  if (!looping && target?.loopRestart) target = null;
  scheduleRangeEnd();
  if (isPlaybackDisplay(display) && playing) {
    if (display.node.ended && !target) {
      advancePlayback(display.node);
      return;
    }
    prepareNextWindow(display.node);
  }
  renderState();
}

let copyTimer: number | undefined;
copyContext.addEventListener('click', async () => {
  if (!shown || !actual || !display || activeSeek || target) return;
  const context = {
    ...frameContext(shown, clamp(actual, shown.timeline)),
    selection: timeline.selection,
  };
  try {
    await navigator.clipboard.writeText(JSON.stringify(context));
    copyContext.textContent = 'Copied F' + context.frame;
  } catch {
    copyContext.textContent = 'Copy failed';
  }
  clearTimeout(copyTimer);
  copyTimer = window.setTimeout(() => {
    copyContext.textContent = 'Copy context';
  }, 2000);
});
compare.addEventListener('click', () => syncReference(!!reference.hidden));
play.addEventListener('click', toggle);
loop.addEventListener('click', toggleLoop);
markIn.addEventListener('click', () => markRange('start'));
markOut.addEventListener('click', () => markRange('last'));
clearRange.addEventListener('click', () => markRange(null));
previous.addEventListener('click', () => step(-1));
next.addEventListener('click', () => step(1));
zoom.addEventListener('input', () => {
  timeline.zoom(Number(zoom.value));
});
volume.addEventListener('input', () => {
  if (isPlaybackDisplay(display)) {
    display.node.volume = Number(volume.value);
    display.node.muted = display.node.volume === 0;
  }
});
const shortcuts: Record<string, () => void> = {
  KeyJ: jumpToChange,
  KeyP: pinFrame,
  KeyB: () => {
    if (!compare.hidden) compare.click();
  },
  KeyD: () => {
    statistics.hidden = !statistics.hidden;
    syncStatistics();
  },
  KeyI: () => markIn.click(),
  KeyO: () => markOut.click(),
  KeyX: () => clearRange.click(),
  KeyL: () => loop.click(),
};
document.addEventListener('keydown', (event) => {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    (event.target as HTMLElement).closest(
      'input, button, summary, details, textarea, select, [contenteditable]',
    ) ||
    event.altKey ||
    event.metaKey ||
    event.ctrlKey
  )
    return;
  const shortcut = shortcuts[event.code];
  if (!event.shiftKey && shortcut) {
    event.preventDefault();
    if (!event.repeat) shortcut();
    return;
  }
  if (
    event.target === byId('timeline') &&
    !event.shiftKey &&
    (event.code === 'ArrowUp' ||
      event.code === 'ArrowDown' ||
      event.code === 'Escape')
  ) {
    if (!shown || !actual || !display || activeSeek) return;
    event.preventDefault();
    let selection: string | undefined;
    if (event.code !== 'Escape') {
      const direction = event.code === 'ArrowDown' ? 1 : -1;
      const frame = clamp(actual, shown.timeline);
      selection = adjacentSelection(
        shown,
        frame,
        timeline.selection,
        direction,
      );
    }
    if (timeline.selectForReview(selection)) {
      byId('selection-status').textContent = selection
        ? 'Selected ' + selection
        : 'Selection cleared';
      void sendPresence();
    }
  } else if (event.code === 'Space') {
    event.preventDefault();
    if (!event.repeat) toggle();
  } else if (event.code === 'Home' || event.code === 'End') {
    const model = shown?.timeline ?? preferred()?.timeline;
    if (!model?.frameCount) return;
    event.preventDefault();
    jumpTo(event.code === 'Home' ? 0 : model.frameCount - 1, model);
  } else if (event.code === 'ArrowLeft' || event.code === 'ArrowRight') {
    event.preventDefault();
    step(event.code === 'ArrowLeft' ? -1 : 1, event.shiftKey);
  }
});
byId('retry').addEventListener('click', () => {
  localError = '';
  void post('retry', {}).catch(() => {});
});

const events = new EventSource('events');
if (!recording)
  events.addEventListener('edit', (event: MessageEvent<string>) => {
    const { before, version } = JSON.parse(event.data) as {
      before: Timeline;
      version: Version;
    };
    timeline.enqueue(before, version);
  });
events.addEventListener('error', () => {
  progress = null;
  renderRevision();
  connection.textContent = 'Reconnecting';
  connection.dataset.connected = 'false';
});
events.addEventListener('open', () => {
  connection.textContent = 'Live';
  connection.dataset.connected = 'true';
  sendPresence();
});
events.addEventListener('message', (event: MessageEvent<string>) => {
  const latest = JSON.parse(event.data) as Snapshot;
  if (latest.protocol !== protocol) {
    localError =
      'This preview page and service use different protocol versions. Reload the page.';
    renderState();
    return;
  }
  if (
    snapshot?.sessionId === latest.sessionId &&
    latest.generation < snapshot.generation
  )
    return;
  if (
    snapshot?.generation !== latest.generation ||
    snapshot?.sessionId !== latest.sessionId ||
    snapshot?.candidate?.revision !== latest.candidate?.revision
  )
    localError = '';
  snapshot = latest;
  update();
});
renderState();
