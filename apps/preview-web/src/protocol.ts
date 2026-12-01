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
  protocol: number;
  sessionId: string;
  generation: number;
  candidate: Version | null;
  lastGood: Version | null;
  error: { generation: number; message: string; retryable: boolean } | null;
};
export type Position = { frame: number; rate: Rate };

export function clamp(position: Position | null, timeline: Timeline) {
  if (!position || !timeline.frameCount) return 0;
  const { frameRate } = timeline;
  const { frame, rate } = position;
  const mapped =
    (BigInt(frame) * BigInt(rate.denominator) * BigInt(frameRate.numerator)) /
    (BigInt(rate.numerator) * BigInt(frameRate.denominator));
  return Math.min(timeline.frameCount - 1, Number(mapped));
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
