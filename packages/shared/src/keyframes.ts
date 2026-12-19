import type { VisualTransform } from './index.js';
import { ease, easingBounds, lerp } from './motion.js';
import type { MotionEasing, NamedEasing } from './motion.js';

export const animatedProperties = [
  'x',
  'y',
  'scale',
  'rotation',
  'opacity',
] as const;
export type AnimatedProperty = (typeof animatedProperties)[number];
export type KeyframeEasing = MotionEasing;
export interface KeyframeTime {
  numerator: number;
  denominator: number;
}
export interface VisualKeyframe {
  time: KeyframeTime;
  value: number;
  easing: KeyframeEasing;
  curve?: [number, number] | undefined;
  curveValue?: number | undefined;
  curveAmplitude?: number | undefined;
}
export type VisualKeyframes = Partial<
  Record<AnimatedProperty, VisualKeyframe[] | undefined>
>;
export interface VisualAnimation {
  start: KeyframeTime;
  keyframes: VisualKeyframes;
}

type PositionKey = Pick<
  VisualKeyframe,
  'value' | 'curveValue' | 'curveAmplitude'
>;

export function scalePositionKeys<
  T extends Partial<Record<'x' | 'y', PositionKey[] | undefined>>,
>(tracks: T, scale: number): T {
  const scaleAxis = (keys: readonly PositionKey[]) =>
    keys.map((key) => ({
      ...key,
      value: key.value * scale,
      curveValue:
        key.curveValue === undefined ? undefined : key.curveValue * scale,
      curveAmplitude:
        key.curveAmplitude === undefined
          ? undefined
          : key.curveAmplitude * scale,
    }));
  return {
    ...tracks,
    ...(tracks.x && { x: scaleAxis(tracks.x) }),
    ...(tracks.y && { y: scaleAxis(tracks.y) }),
  };
}

export const visualDefaults = {
  x: 0,
  y: 0,
  scale: 1,
  rotation: 0,
  opacity: 1,
} as const;
export const visualRanges = {
  x: [-32768, 32768],
  y: [-32768, 32768],
  scale: [0.01, 4],
  rotation: [-36000, 36000],
  opacity: [0, 1],
} as const;

export function clampVisualValue(property: AnimatedProperty, value: number) {
  const [min, max] = visualRanges[property];
  return Math.max(min, Math.min(max, value));
}

function curveValue(key: VisualKeyframe) {
  return key.curveValue ?? key.value;
}

export function maximumVisualScale(
  visual: VisualTransform,
  keyframes?: VisualKeyframes,
) {
  const keys = keyframes?.scale;
  if (!keys?.length) return visual.scale ?? visualDefaults.scale;
  let maximum = keys[0]!.value;
  for (let i = 1; i < keys.length; i++) {
    const left = keys[i - 1]!;
    const right = keys[i]!;
    maximum = Math.max(maximum, right.value);
    if (typeof left.easing === 'string') continue;
    const [start, end] = left.curve ?? [0, 1];
    const from = ease(start, left.easing);
    const to = ease(end, left.easing);
    const [lo, hi] = easingBounds(left.easing);
    const startValue = curveValue(left);
    const endValue = curveValue(right);
    const delta = endValue - startValue;
    const amplitude =
      left.curveAmplitude ?? (to === from ? 0 : delta / (to - from));
    const affineStart = startValue - amplitude * from;
    const affineEnd = endValue - amplitude * to;
    maximum = Math.max(
      maximum,
      Math.max(affineStart, affineEnd) +
        Math.max(lo * amplitude, hi * amplitude),
    );
  }
  return Math.min(visualRanges.scale[1], maximum);
}

export function usesLayerTransform(
  rotation: number | undefined,
  animated: boolean,
) {
  return animated || !!rotation;
}

const zero = { numerator: 0, denominator: 1 };
export function timeDifferenceNumerator(a: KeyframeTime, b: KeyframeTime) {
  return (
    BigInt(a.numerator) * BigInt(b.denominator) -
    BigInt(b.numerator) * BigInt(a.denominator)
  );
}
function difference(a: KeyframeTime, b: KeyframeTime) {
  return {
    n: timeDifferenceNumerator(a, b),
    d: BigInt(a.denominator) * BigInt(b.denominator),
  };
}

function easingProgress(
  easing: NamedEasing,
  t: number,
  [a, b]: [number, number],
): number {
  if (easing === 'linear') return t;
  if (easing === 'ease-in')
    return t * ((2 * a) / (a + b) + ((b - a) / (a + b)) * t);
  if (easing === 'ease-out') {
    const remaining = 1 - a + (1 - b);
    return t * ((2 * (1 - a)) / remaining - ((b - a) / remaining) * t);
  }
  if (b <= 0.5) return easingProgress('ease-in', t, [a, b]);
  if (a >= 0.5) return easingProgress('ease-out', t, [a, b]);
  const turn = 0.5 - a;
  const progress = (distance: number) => {
    if (distance <= turn) return distance * (2 * a + distance);
    const afterTurn = distance - turn;
    return turn * (0.5 + a) + afterTurn * (1 - afterTurn);
  };
  return progress((b - a) * t) / progress(b - a);
}

export function keyframeProgress(
  time: KeyframeTime,
  from: KeyframeTime,
  to: KeyframeTime,
) {
  const elapsed = difference(time, from);
  const span = difference(to, from);
  return Number(elapsed.n * span.d) / Number(elapsed.d * span.n);
}

export type KeyframeLocator = (
  keys: readonly VisualKeyframe[],
  time: KeyframeTime,
  start: KeyframeTime,
) => { right: number; progress: number };

const locateKeyframe: KeyframeLocator = (keys, time, start) => {
  const offset = difference(time, start);
  const relative = (key: KeyframeTime) =>
    offset.n * BigInt(key.denominator) - BigInt(key.numerator) * offset.d;
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (relative(keys[mid]!.time) >= 0n) lo = mid + 1;
    else hi = mid;
  }
  const left = keys[lo - 1];
  const right = keys[lo];
  if (!left || !right) return { right: lo, progress: 0 };
  const span = difference(right.time, left.time);
  return {
    right: lo,
    progress:
      Number(relative(left.time) * BigInt(right.time.denominator)) /
      Number(offset.d * span.n),
  };
};

export function sampleKeyframes(
  keys: readonly VisualKeyframe[],
  time: KeyframeTime,
  start: KeyframeTime = zero,
  locate = locateKeyframe,
): number {
  const { right: index, progress: t } = locate(keys, time, start);
  if (index === 0) return curveValue(keys[0]!);
  const left = keys[index - 1]!;
  const startValue = curveValue(left);
  const right = keys[index];
  if (!right) return startValue;
  const endValue = curveValue(right);
  if (typeof left.easing !== 'string') {
    const [from, to] = left.curve ?? [0, 1];
    const a = ease(from, left.easing);
    const b = ease(to, left.easing);
    const progress = ease(lerp(from, to, t), left.easing);
    const amplitude = left.curveAmplitude;
    if (amplitude !== undefined)
      return (
        lerp(startValue, endValue, t) + amplitude * (progress - lerp(a, b, t))
      );
    return lerp(startValue, endValue, a === b ? t : (progress - a) / (b - a));
  }
  if (startValue === endValue) return startValue;
  const progress = easingProgress(left.easing, t, left.curve ?? [0, 1]);
  const value = lerp(startValue, endValue, progress);
  return Math.max(
    Math.min(startValue, endValue),
    Math.min(Math.max(startValue, endValue), value),
  );
}

export function evaluateVisual<T extends VisualTransform>(
  visual: T,
  keyframes: VisualKeyframes | undefined,
  time: KeyframeTime,
  start?: KeyframeTime,
  locate?: KeyframeLocator,
): T {
  if (!keyframes) return visual;
  const result = { ...visual };
  for (const property of animatedProperties) {
    const keys = keyframes[property];
    if (keys?.length)
      result[property] = clampVisualValue(
        property,
        sampleKeyframes(keys, time, start, locate),
      );
  }
  return result;
}
