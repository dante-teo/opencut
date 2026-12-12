import { maxTimelineClips } from '@opencut/shared';
import { z } from 'zod';
import { clipSpeedSchema } from './clip-timing.js';
import {
  authoredFrameRate,
  divideRatios,
  frameRateSchema,
  frameTime,
  rationalTime,
  subtractTimes,
  timeSchema,
  type RationalTime,
} from './time.js';
import { videoId } from './video-definition.js';

const frame = z.int().nonnegative();
const placement = z.strictObject({
  id: z.string(),
  asset: z.string(),
  at: frame,
  frameRate: z.union([z.int().positive(), frameRateSchema]),
  muted: z.boolean().optional(),
});
const point = z.strictObject({ frame, source: z.union([frame, timeSchema]) });
const remap = placement.extend({
  points: z
    .array(point)
    .min(2)
    .max(maxTimelineClips + 1),
});
export type TimeRemap = z.input<typeof remap>;

/** Local output frames mapped to absolute source positions. The final point is exclusive. */
export function timeRemap(input: TimeRemap) {
  const { id, asset, at, frameRate, points, muted } = remap.parse(input);
  const rate = authoredFrameRate(frameRate);
  if (points[0]!.frame !== 0)
    throw new RangeError('Start the remap at local frame zero.');
  const source = (value: number | RationalTime) =>
    typeof value === 'number' ? frameTime(value, rate) : value;
  return points.slice(1).map((end, i) => {
    const start = points[i]!;
    if (end.frame <= start.frame || !Number.isSafeInteger(at + end.frame))
      throw new RangeError(
        'Remap output frames must increase within the safe integer range.',
      );
    const sourceIn = source(start.source);
    const sourceOut = source(end.source);
    const span = subtractTimes(sourceOut, sourceIn);
    const duration = frameTime(end.frame - start.frame, rate);
    const speed = clipSpeedSchema.parse(divideRatios(span, duration));
    return {
      id: videoId(id, String(start.frame)),
      asset,
      at: at + start.frame,
      sourceIn,
      sourceOut,
      speed,
      ...(muted !== undefined && { muted }),
    };
  });
}

const ramp = placement.extend({
  sourceIn: frame,
  duration: z.int().positive(),
  startSpeed: clipSpeedSchema,
  endSpeed: clipSpeedSchema,
  steps: z.int().min(1).max(maxTimelineClips).optional(),
});
export type SpeedRamp = z.input<typeof ramp>;

/** Integrate a linear speed ramp at frame boundaries using integer arithmetic. */
export function speedRamp(input: SpeedRamp) {
  const {
    sourceIn,
    duration,
    startSpeed: a,
    endSpeed: b,
    steps = Math.min(duration, 16),
    ...base
  } = ramp.parse(input);
  if (steps > duration)
    throw new RangeError('Choose at most one step per frame.');
  const rate = authoredFrameRate(base.frameRate);
  // Integrate v(t) over local frames. Both endpoint speeds share one
  // denominator so fractional positions are rounded only by the sampler.
  const frames = BigInt(duration);
  const start = BigInt(a.numerator) * BigInt(b.denominator);
  const end = BigInt(b.numerator) * BigInt(a.denominator);
  const unit = BigInt(a.denominator) * BigInt(b.denominator);
  const origin = BigInt(sourceIn) * unit;
  const denominator = 2n * frames * unit * BigInt(rate.numerator);
  const points = Array.from({ length: steps + 1 }, (_, i) => {
    const t = (frames * BigInt(i)) / BigInt(steps);
    const position = 2n * frames * (origin + t * start) + (end - start) * t * t;
    return {
      frame: Number(t),
      source: rationalTime(position * BigInt(rate.denominator), denominator),
    };
  });
  return timeRemap({ ...base, points });
}
