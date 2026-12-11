import { clamp, clock, contains, protocol, seconds } from './protocol.js';
import type {
  Media,
  Position,
  Snapshot,
  Timeline,
  Version,
} from './protocol.js';
import { reducedMotion } from './timeline-motion.js';
import { TimelineView } from './timeline.js';

const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const picture = byId('picture');
const placeholder = byId('placeholder');
const status = byId('status');
const error = byId<HTMLDetailsElement>('error');
const play = byId<HTMLButtonElement>('play');
const previous = byId<HTMLButtonElement>('previous');
const next = byId<HTMLButtonElement>('next');
const volume = byId<HTMLInputElement>('volume');
const zoom = byId<HTMLInputElement>('zoom');
const connection = byId('connection');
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
let target: Position | null = null;
let playing = false;
let message = '';
let localError = '';
let task: { generation: number; abort: AbortController } | null = null;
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
            ? { resource: display.media.resource, frame: actual.frame }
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
function sendPresence() {
  void lease([...own.keys()], [], true).catch(() => {});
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

function renderState() {
  const pending = recording ? null : (snapshot?.candidate ?? null);
  const model =
    shown?.timeline ??
    pending?.timeline ??
    (recording ? null : snapshot?.lastGood?.timeline);
  timeline.show(shown, pending);
  byId('project').textContent = model?.name ?? 'Live Preview';
  picture.dataset.pending = String(
    Boolean(shown && pending && shown.generation !== pending.generation),
  );
  const hasFrames = Boolean(model?.frameCount);
  play.disabled = !hasFrames;
  previous.disabled = !hasFrames;
  next.disabled = !hasFrames;
  play.textContent = playing ? 'Ⅱ' : '▶';
  play.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  const diagnostics = localError || snapshot?.error?.message || '';
  if (!diagnostics) error.open = false;
  byId('diagnostics').textContent = diagnostics;
  error.hidden = !diagnostics;
  status.textContent =
    message ||
    (shown &&
    pending?.generation !== shown.generation &&
    pending &&
    !diagnostics
      ? 'Preparing updated preview…'
      : '');
  placeholder.hidden = display !== null;
  placeholder.textContent =
    shown && !shown.timeline.frameCount
      ? 'The timeline is empty.'
      : diagnostics
        ? 'Preview unavailable'
        : 'Preparing a preview…';
  if (model) renderPosition(model);
  else timeline.move(actual, target);
}

function renderPosition(model: Timeline) {
  const frame = clamp(actual, model);
  const stamp = clock(seconds(frame, model.frameRate));
  const duration = clock(seconds(model.frameCount, model.frameRate));
  byId('time').textContent =
    stamp + ' / ' + duration + (model.frameCount ? ' · F' + frame : '');
  timeline.move(actual, target, playing && !target);
}

function preferred() {
  const candidate = snapshot?.candidate;
  const good = snapshot?.lastGood;
  if (recording)
    return candidate && candidate.generation === recordingGeneration
      ? candidate
      : shown;
  if (!shown && good?.full && candidate?.generation !== good.generation)
    return good;
  return (candidate?.revision ? candidate : null) ?? good ?? shown;
}

function invalidateTask() {
  clearLookahead();
  task?.abort.abort();
  task = null;
}

function update() {
  const version = preferred();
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
    if (!playing && !current) return;
    if (playing && current && !current.paused) return;
    if (playing && current?.ended && lookahead?.owner === display) return;
  }
  clearLookahead();
  const abort = new AbortController();
  task = { generation: version.generation, abort };
  void prepare(version, abort.signal)
    .catch((cause: unknown) => {
      if (abort.signal.aborted) return;
      if (
        cause instanceof RequestFailure &&
        [409, 410, 503].includes(cause.status)
      ) {
        window.setTimeout(update, 160);
        return;
      }
      localError = cause instanceof Error ? cause.message : String(cause);
      message = '';
      renderState();
    })
    .finally(() => {
      if (task?.abort !== abort) return;
      task = null;
      if (isPlaybackDisplay(display) && !display.node.paused)
        prepareNextWindow(display.node);
    });
}

async function request(
  version: Version,
  frame: number,
  kind: 'frame' | 'window',
  signal: AbortSignal,
  waitForFullMs?: number,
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
      waitForFullMs,
    },
    signal,
  );
  const media = (await response.json()) as Media;
  retain(media);
  if (
    signal.aborted ||
    id !== requestId ||
    media.protocol !== protocol ||
    media.sessionId !== snapshot?.sessionId ||
    media.generation !== version.generation ||
    media.requestId !== id ||
    media.revision !== version.revision ||
    !contains(media, frame)
  ) {
    release(media);
    signal.throwIfAborted();
    throw new RequestFailure(409, 'Preview request was superseded.');
  }
  return media;
}

function targetFrame(version: Version) {
  return clamp(target ?? actual, version.timeline);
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

function commit(version: Version, frame: number, next: Display | null) {
  const previous = display;
  const edit = shown?.revision && shown.revision !== version.revision;
  display = next;
  failedLookahead = null;
  shown = version;
  actual = version.timeline.frameCount
    ? { frame, rate: version.timeline.frameRate }
    : null;
  target = null;
  message = '';
  if (next) {
    next.node.dataset.generation = String(version.generation);
    next.node.dataset.frame = String(frame);
    next.node.dataset.kind = next.media.kind;
    next.node.dataset.start = String(next.media.start);
    next.node.dataset.end = String(next.media.end);
    delete next.node.dataset.staged;
  }
  if (
    edit &&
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

async function showFrame(version: Version, signal: AbortSignal) {
  const frame = targetFrame(version);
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
    image.src = 'media/' + media.resource;
    await ready;
    if (image.decode) await image.decode();
    signal.throwIfAborted();
    commit(version, frame, next);
    committed = true;
  } finally {
    if (!committed) dispose(next);
  }
}

async function buffer(
  node: HTMLVideoElement,
  media: Media,
  frame: number,
  rate: Timeline['frameRate'],
  signal: AbortSignal,
  center = true,
) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  await waitFor(node, ['loadedmetadata'], () => node.readyState >= 1, timeout);
  // Center user seeks inside a frame to avoid selecting its prior neighbor.
  // Window continuation starts at the exact frame boundary.
  const time = seconds(frame - media.start + (center ? 0.25 : 0), rate);
  if (Math.abs(node.currentTime - time) > 0.001) node.currentTime = time;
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

function stagePlayback(media: Media): PlaybackDisplay {
  const node = stage(players.find((player) => player !== display?.node)!);
  node.muted = true;
  node.src = 'media/' + media.resource;
  return { media, node };
}

async function startPlayback(video: HTMLVideoElement, signal?: AbortSignal) {
  video.volume = Number(volume.value);
  video.muted = video.volume === 0;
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

function promoteLookahead(current: Lookahead) {
  if (
    lookahead !== current ||
    current.state.kind !== 'ready' ||
    !current.owner.node.ended ||
    !playing ||
    target ||
    display !== current.owner ||
    preferred()?.generation !== current.version.generation
  )
    return false;
  lookahead = null;
  const { next } = current.state;
  commit(current.version, current.frame, next);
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
    owner.media.kind !== 'window' ||
    owner.media.end >= version.timeline.frameCount
  )
    return;
  // Start early because a cached window can be much quicker than its successor.
  lookahead = {
    owner,
    version,
    frame: owner.media.end,
    abort: new AbortController(),
    state: { kind: 'requesting' },
  };
  const remainingSeconds =
    seconds(owner.media.end - owner.media.start, version.timeline.frameRate) -
    video.currentTime;
  const waitForFullMs = Math.max(
    0,
    Math.floor(remainingSeconds * 1000) - windowRenderBudgetMs,
  );
  void loadNextWindow(lookahead, waitForFullMs);
}

async function loadNextWindow(current: Lookahead, waitForFullMs: number) {
  const { owner, version, frame } = current;
  const { frameRate } = version.timeline;
  // Keep an in-flight render when its owner reaches the join. Timing out
  // here would make the fallback request render the same window again.
  const signal = current.abort.signal;
  try {
    const next = await choosePlayback(version, frame, signal, waitForFullMs);
    if (signal.aborted || current !== lookahead) {
      release(next);
      signal.throwIfAborted();
      return;
    }
    const staged = stagePlayback(next);
    current.state = { kind: 'buffering', next: staged };
    await buffer(staged.node, next, frame, frameRate, signal, false);
    signal.throwIfAborted();
    current.state = { kind: 'ready', next: staged };
    promoteLookahead(current);
  } catch {
    if (current !== lookahead) return;
    clearLookahead();
    failedLookahead = owner;
    if (display === owner && owner.node.ended && playing) {
      target = { frame, rate: frameRate };
      update();
    }
  }
}

function stopAtCurrentFrame() {
  if (isPlaybackDisplay(display)) display.node.pause();
}

async function choosePlayback(
  version: Version,
  frame: number,
  signal: AbortSignal,
  waitForFullMs?: number,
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
  return request(version, frame, 'window', signal, waitForFullMs);
}

async function showPlayback(version: Version, signal: AbortSignal) {
  const rate = version.timeline.frameRate;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const frame = targetFrame(version);
    if (attempt >= 2 || !isPlaybackDisplay(display) || display.node.paused) {
      stopAtCurrentFrame();
      message = 'Buffering…';
      renderState();
    }
    const media = await choosePlayback(version, frame, signal);
    const next = stagePlayback(media);
    const video = next.node;
    let committed = false;
    let cleared = false;
    const clearStaging = () => {
      if (committed || cleared) return;
      cleared = true;
      dispose(next);
    };
    signal.addEventListener('abort', clearStaging, { once: true });
    try {
      await buffer(video, media, frame, rate, signal);
      const latest = targetFrame(version);
      if (!contains(media, latest)) continue;
      // Freeze the old video and audio before the final positioning and swap.
      stopAtCurrentFrame();
      if (latest !== frame) await buffer(video, media, latest, rate, signal);
      signal.throwIfAborted();
      commit(version, latest, next);
      committed = true;
      await startPlayback(video, signal);
      return;
    } finally {
      signal.removeEventListener('abort', clearStaging);
      clearStaging();
    }
  }
}

async function prepare(version: Version, signal: AbortSignal) {
  if (!version.timeline.frameCount) {
    playing = false;
    commit(version, 0, null);
    return;
  }
  if (playing) await showPlayback(version, signal);
  else await showFrame(version, signal);
  if (preferred()?.generation !== version.generation && !signal.aborted)
    queueMicrotask(() => {
      window.setTimeout(update, 0);
    });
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
    prepareNextWindow(video);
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
  video.addEventListener(
    'waiting',
    () => {
      if (display?.node !== video || !playing) return;
      message = 'Buffering…';
      renderState();
    },
    options,
  );
  video.addEventListener(
    'playing',
    () => {
      if (display?.node !== video) return;
      message = '';
      renderState();
      prepareNextWindow(video);
    },
    options,
  );
  video.addEventListener(
    'ended',
    () => {
      if (!shown || display?.node !== video || !playing) return;
      const { media } = display;
      const { frameCount, frameRate: rate } = shown.timeline;
      actual = { frame: media.end - 1, rate };
      if (media.end < frameCount) {
        if (lookahead?.owner === display) {
          if (!promoteLookahead(lookahead)) {
            message = 'Buffering…';
            renderState();
          }
          return;
        }
        target = { frame: media.end, rate };
        message = 'Buffering…';
      } else {
        playing = false;
      }
      invalidateTask();
      update();
    },
    options,
  );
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

function seek(frame: number, model: Timeline, settled: boolean) {
  if (!model.frameCount) return;
  const clamped = Math.max(0, Math.min(model.frameCount - 1, frame));
  target = { frame: clamped, rate: model.frameRate };
  activeSeek = !settled;
  message = '';
  localError = '';
  invalidateTask();
  stopAtCurrentFrame();
  renderState();
  clearTimeout(seekTimer);
  if (settled) update();
  else
    seekTimer = window.setTimeout(() => {
      activeSeek = false;
      update();
    }, 85);
}

function toggle() {
  const model = shown?.timeline ?? preferred()?.timeline;
  if (!model?.frameCount) return;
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
  invalidateTask();
  if (playing) {
    // Safari grants audible playback permission per element during a gesture.
    for (const player of players) {
      if (player === display?.node) continue;
      void player.play().catch(() => {});
      player.pause();
    }
  }
  if (resumeExisting && isPlaybackDisplay(display)) {
    void display.node.play().catch(() => {
      playing = false;
      message = 'Press Play to resume.';
      renderState();
    });
    renderState();
    return;
  }
  if (!playing) stopAtCurrentFrame();
  else if (clamp(actual, model) >= model.frameCount - 1 && !target)
    target = { frame: 0, rate: model.frameRate };
  update();
}

function step(delta: number) {
  const model = shown?.timeline ?? preferred()?.timeline;
  if (!model) return;
  playing = false;
  seek(clamp(target ?? actual, model) + delta, model, true);
}

play.addEventListener('click', toggle);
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
document.addEventListener('keydown', (event) => {
  if (
    (event.target as HTMLElement).closest('input, button, summary, details') ||
    event.metaKey ||
    event.ctrlKey
  )
    return;
  if (event.code === 'Space') {
    event.preventDefault();
    if (!event.repeat) toggle();
  } else if (event.code === 'ArrowLeft' || event.code === 'ArrowRight') {
    event.preventDefault();
    step(event.code === 'ArrowLeft' ? -1 : 1);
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
    snapshot?.error?.message !== latest.error?.message
  )
    localError = '';
  snapshot = latest;
  update();
});
renderState();
