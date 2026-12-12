import { ease, lerp, type NamedEasing } from '@opencut/shared';

export interface Cue {
  start: number;
  end: number;
  easing?: NamedEasing;
}

function fraction(value: number) {
  if (!Number.isFinite(value) || value < 0 || value > 1)
    throw new RangeError('Expected a fraction from 0 to 1.');
  return value;
}

function stagger(value: number) {
  if (fraction(value) === 1)
    throw new RangeError('Stagger must leave time for motion.');
  return value;
}

/** Reserve part of a fixed cue for stagger. Even the last item finishes on time. */
export function cueProgress(
  time: number,
  { start, end, easing = 'ease-out' }: Cue,
  offset = 0,
) {
  if (![time, start, end].every(Number.isFinite) || end <= start)
    throw new RangeError('Expected finite time and an increasing cue.');
  stagger(offset);
  return ease(((time - start) / (end - start) - offset) / (1 - offset), easing);
}

function items<T>(count: number, make: (i: number) => T) {
  if (!Number.isInteger(count) || count < 1 || count > 256)
    throw new RangeError('Expected 1 to 256 items.');
  return Array.from({ length: count }, (_, i) => make(i));
}

/** Entry poses for already shaped text units. Sample again earlier for echoes. */
export function typeWave(
  time: number,
  count: number,
  cue: Cue & {
    rise: number;
    spread?: number;
    twist?: number;
    reverse?: boolean;
  },
) {
  const spread = stagger(cue.spread ?? 0.5);
  return items(count, (i) => {
    const rank = (cue.reverse ? count - i - 1 : i) / Math.max(1, count - 1);
    const p = cueProgress(time, cue, spread * rank);
    const lift = (1 - p) * cue.rise;
    return {
      i,
      opacity: Math.min(1, p * 3),
      transform: `translate(0 ${lift}) rotate(${(cue.twist ?? 0) * (1 - p)})`,
    };
  });
}

export interface Pose {
  x: number;
  y: number;
  angle?: number;
  scale?: number;
}

type Order = 'forward' | 'center' | 'reverse';

function staggerRank(i: number, count: number, order: Order = 'forward') {
  if (count === 1) return 0;
  if (order === 'center') {
    // An even group has two leaders at the same distance from the center.
    const center = (count - 1) / 2;
    return Math.floor(Math.abs(i - center)) / Math.max(1, Math.floor(center));
  }
  const rank = i / (count - 1);
  return order === 'reverse' ? 1 - rank : rank;
}

/** Match items by stable index. Bow each route along its own normal. */
export function reflow(
  time: number,
  count: number,
  cue: Cue & {
    from: (i: number) => Pose;
    to: (i: number) => Pose;
    arc?: number;
    spread?: number;
    order?: Order;
  },
) {
  const spread = stagger(cue.spread ?? 0.25);
  const timing = { easing: 'ease-in-out', ...cue } as const;
  return items(count, (i) => {
    const delay = staggerRank(i, count, cue.order) * spread;
    const p = cueProgress(time, timing, delay);
    const a = cue.from(i);
    const b = cue.to(i);
    const bend = (cue.arc ?? 0) * 4 * p * (1 - p);
    const x = lerp(a.x, b.x, p) - (b.y - a.y) * bend;
    const y = lerp(a.y, b.y, p) + (b.x - a.x) * bend;
    const angle = lerp(a.angle ?? 0, b.angle ?? 0, p);
    const scale = lerp(a.scale ?? 1, b.scale ?? 1, p);
    return {
      i,
      x,
      y,
      angle,
      scale,
      transform: `translate(${x} ${y}) rotate(${angle}) scale(${scale})`,
    };
  });
}

/** Stratified radial emission. No simulation, history or mutable random stream. */
export function burst(
  time: number,
  count: number,
  cue: Cue & {
    random: (key: string) => number;
    id: string;
    radius: number;
    gravity?: number;
    spread?: number;
    origin?: number;
    sweep?: number;
  },
) {
  const spread = stagger(cue.spread ?? 0.2);
  const lifetime: Cue = { start: cue.start, end: cue.end, easing: 'linear' };
  return items(count, (i) => {
    const draw = (key: string) => fraction(cue.random(`${cue.id}:${i}:${key}`));
    const delay = spread * draw('delay');
    const age = cueProgress(time, lifetime, delay);
    const p = ease(age, cue.easing ?? 'ease-out');
    const angle =
      (cue.origin ?? 0) + ((cue.sweep ?? 360) * (i + draw('angle'))) / count;
    const radians = (angle * Math.PI) / 180;
    const r = cue.radius * p * (0.55 + 0.45 * draw('distance'));
    const x = Math.cos(radians) * r;
    const y = Math.sin(radians) * r + (cue.gravity ?? 0) * age ** 2;
    const opacity = Math.min(1, age * 12) * (1 - age ** 2);
    return {
      i,
      x,
      y,
      opacity,
      transform: `translate(${x} ${y}) rotate(${angle}) scale(${1 - p * 0.85} 1)`,
    };
  });
}

/** A single accent with independent attack and release times. */
export function pulse(time: number, start: number, peak: number, end: number) {
  return (
    cueProgress(time, { start, end: peak }) -
    cueProgress(time, { start: peak, end })
  );
}

/** Finite spring displacement. Overshoot belongs on geometry, never on measured data. */
export function spring(
  time: number,
  start: number,
  end: number,
  feel: 'soft' | 'snappy' = 'soft',
) {
  const t = cueProgress(time, { start, end, easing: 'linear' });
  return ease(t, {
    type: 'spring',
    mass: 1,
    stiffness: 220,
    damping: feel === 'soft' ? 16 : 21,
    duration: 0.65,
  });
}
