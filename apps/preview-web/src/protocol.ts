export const protocol = 1;

export type Rate = { numerator: number; denominator: number };
export type Item = {
  id: string;
  label: string;
  kind: string;
  stable: boolean;
  start: number;
  end: number;
  anchor?: number;
  hasThumbnails?: boolean;
  hasWaveform?: boolean;
};
export type Track = {
  id: string;
  name: string;
  kind: string;
  stable: boolean;
  items: Item[];
};
export type Timeline = {
  scrubKey?: string;
  name: string;
  frameRate: Rate;
  frameCount: number;
  width: number;
  height: number;
  tracks: Track[];
  markers: { id: string; label: string; frame: number }[];
};
type Bounds = { track: string; start: number; end: number };
export type Change = {
  id: string;
  kind:
    | 'added'
    | 'removed'
    | 'changed'
    | 'moved'
    | 'resized'
    | 'replaced'
    | 'slipped';
  before: Bounds | null;
  after: Bounds | null;
  direction?: -1 | 1;
};
type CutPair = { original: string; left: string; right: string };
export type Diff = {
  items: Change[];
  tracks: Change[];
  splits: CutPair[];
  joins: CutPair[];
  ripples: { at: number; items: string[] }[];
  settings: boolean;
  markers: boolean;
};
export type Media = {
  protocol: number;
  sessionId: string;
  generation: number;
  requestId: number;
  revision: string;
  resource: string;
  kind: 'frame' | 'window' | 'full';
  start: number;
  end: number;
  width: number;
  height: number;
  quality: string;
  composition: 'preview-size' | 'project-size';
};
export type Version = {
  generation: number;
  timeline: Timeline;
  revision: string | null;
  baseGeneration: number | null;
  diff: Diff;
  full: Media | null;
};
export type Snapshot = {
  review?: boolean;
  protocol: number;
  sessionId: string;
  generation: number;
  candidate: Version | null;
  lastGood: Version | null;
  error: { generation: number; message: string; retryable: boolean } | null;
};
export type Position = { frame: number; rate: Rate };

function frameTicks(frame: number, rate: Rate, target: Rate) {
  return BigInt(frame) * BigInt(rate.denominator) * BigInt(target.numerator);
}

function mapBoundary(
  { frame, rate }: Position,
  target: Rate,
  edge: 'start' | 'end',
) {
  const divisor = BigInt(rate.numerator) * BigInt(target.denominator);
  if (edge === 'start')
    return Number(frameTicks(frame, rate, target) / divisor);
  const exclusive = frameTicks(frame + 1, rate, target);
  return Number((exclusive + divisor - 1n) / divisor);
}

export function clamp(position: Position | null, timeline: Timeline) {
  if (!position || !timeline.frameCount) return 0;
  return Math.min(
    timeline.frameCount - 1,
    mapBoundary(position, timeline.frameRate, 'start'),
  );
}

export function seconds(frame: number, rate: Rate) {
  return (frame * rate.denominator) / rate.numerator;
}

export function clock(time: number, decimals = 3) {
  const scale = 10 ** decimals;
  const ticks = Math.floor(time * scale + 0.000001);
  const whole = Math.floor(ticks / scale);
  const minutes = String(Math.floor(whole / 60)).padStart(2, '0');
  const s = String(whole % 60).padStart(2, '0');
  return (
    minutes +
    ':' +
    s +
    (decimals ? '.' + String(ticks % scale).padStart(decimals, '0') : '')
  );
}

export function contains(media: Media, frame: number) {
  return media.start <= frame && frame < media.end;
}

export function preferredVersion(
  snapshot: Snapshot | null,
  shown: Version | null,
  recording: boolean,
  recordingGeneration: number | undefined,
) {
  const candidate = snapshot?.candidate;
  const good = snapshot?.lastGood;
  if (snapshot?.review) return good ?? shown;
  if (recording)
    return candidate && candidate.generation === recordingGeneration
      ? candidate
      : shown;
  if (!shown && good?.full && candidate?.generation !== good.generation)
    return good;
  return (candidate?.revision ? candidate : null) ?? good ?? shown;
}

export function previewState({
  snapshot,
  shown,
  recording,
  playing,
  localError,
  message,
}: {
  snapshot: Snapshot | null;
  shown: Version | null;
  recording: boolean;
  playing: boolean;
  localError: string;
  message: string;
}) {
  const pending = recording ? null : (snapshot?.candidate ?? null);
  const model =
    shown?.timeline ??
    pending?.timeline ??
    (recording ? null : snapshot?.lastGood?.timeline);
  const diagnostics = localError || snapshot?.error?.message || '';
  const updating = Boolean(
    shown && pending && pending.generation !== shown.generation,
  );
  const review = snapshot?.review;
  const canPlay = Boolean(model?.frameCount && (!review || shown?.full));
  let status = localError ? '' : message;
  if (!status && !diagnostics) {
    if (updating) status = 'Preparing updated preview…';
    else if (review && canPlay && !playing) status = 'Ready for review';
  }
  const placeholder =
    shown && !shown.timeline.frameCount
      ? 'The timeline is empty.'
      : diagnostics
        ? 'Preview unavailable'
        : review && !shown
          ? 'Preparing the full video for review…'
          : 'Preparing a preview…';
  return {
    model,
    pending,
    updating,
    canPlay,
    status,
    diagnostics,
    placeholder,
  };
}

export function previewFailure(
  version: Version,
  frame: number,
  detail: string,
) {
  const { tracks, frameRate } = version.timeline;
  const active = tracks.flatMap((track) =>
    track.items
      .filter((item) => item.start <= frame && frame < item.end)
      .map((item) => track.name + ' / ' + item.id),
  );
  const location = clock(seconds(frame, frameRate)) + ' · frame ' + frame;
  return [
    'Preview request failed at ' + location + ' · v' + version.generation,
    ...(active.length ? ['Active clips: ' + active.join(', ')] : []),
    detail,
  ].join('\n');
}

export type LoopMarks = { start: Position | null; last: Position | null };

export function setLoopMark(
  marks: LoopMarks,
  edge: keyof LoopMarks,
  position: Position,
): LoopMarks {
  const start = edge === 'start' ? position : marks.start;
  const last = edge === 'last' ? position : marks.last;
  if (
    start &&
    last &&
    frameTicks(start.frame, start.rate, last.rate) >
      frameTicks(last.frame, last.rate, start.rate)
  )
    return edge === 'start' ? { start, last: null } : { start: null, last };
  return { start, last };
}

export function loopRange(marks: LoopMarks, model: Timeline) {
  if (!model.frameCount || (!marks.start && !marks.last)) return null;
  const start = clamp(marks.start, model);
  const end = marks.last
    ? Math.min(
        model.frameCount,
        mapBoundary(marks.last, model.frameRate, 'end'),
      )
    : model.frameCount;
  return { start, end };
}

export function nextPlaybackFrame(
  media: Pick<Media, 'end'>,
  timeline: Pick<Timeline, 'frameCount'>,
  looping: boolean,
  range: ReturnType<typeof loopRange> = null,
) {
  if (looping && range && media.end >= range.end) return null;
  if (media.end < timeline.frameCount) return media.end;
  return looping ? 0 : null;
}

export type BuildProgress = {
  sessionId: string;
  latestBuildGeneration: number | null;
  buildStatus: string;
  playbackReady: boolean;
  cache: {
    generation: number;
    percent: number;
    ranges: {
      start: number;
      end: number;
      state: 'ready' | 'rendering' | 'invalidated' | 'pending' | 'failed';
    }[];
    hits: number;
    diskHits: number;
    bytes: number;
  } | null;
};

export function revisionLabel(
  snapshot: Snapshot | null,
  shown: Version | null,
  progress: BuildProgress | null,
) {
  if (!snapshot) return '';
  const generation = snapshot.generation;
  const current =
    progress?.sessionId === snapshot.sessionId &&
    progress.latestBuildGeneration === generation
      ? progress
      : null;
  const prefix = shown ? 'Showing v' + shown.generation + ' · ' : '';
  const target = shown?.generation === generation ? '' : 'v' + generation + ' ';
  const cache =
    current?.cache?.generation === generation ? current.cache : null;
  if (!generation) return 'Starting';
  if (current?.buildStatus === 'queued') return prefix + 'Save queued';
  const label = prefix + target;
  if (
    snapshot.error?.generation === generation ||
    current?.buildStatus === 'failed'
  )
    return label + 'failed';
  if (!current) return label + 'checking';
  if (current.playbackReady) return label + 'ready';
  if (shown?.generation === generation && !shown.timeline.frameCount)
    return label + 'empty';
  if (cache)
    return (
      label +
      (snapshot.review && cache.percent === 100
        ? 'assembling playback'
        : cache.percent + '% cached')
    );
  return (
    label +
    (current.buildStatus === 'succeeded' ? 'preparing playback' : 'building')
  );
}
