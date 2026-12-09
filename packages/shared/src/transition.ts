import { ease } from './motion.js';
import type { MotionEasing } from './motion.js';

export type TransitionStyle =
  | { kind: 'dip-to-color'; color: string }
  | {
      kind: 'wipe' | 'push' | 'slide';
      direction: 'left' | 'right' | 'up' | 'down';
      easing?: Extract<MotionEasing, { type: 'cubic-bezier' }> | undefined;
    }
  | { kind: 'zoom'; amount: number }
  | { kind: 'blur'; radius: number };

export interface TransitionRamp {
  startFrame: number;
  endFrame: number;
  direction: 'in' | 'out';
  style?: TransitionStyle | undefined;
}

/** Both endpoints are sampled: the last frame of the half-open window is fully resolved. */
export function transitionProgress(frame: number, ramp: TransitionRamp) {
  const progress = Math.max(
    0,
    Math.min(
      1,
      (frame - ramp.startFrame) / (ramp.endFrame - ramp.startFrame - 1),
    ),
  );
  const style = ramp.style;
  return style && 'easing' in style ? ease(progress, style.easing) : progress;
}

export function transitionOpacity(frame: number, ramp: TransitionRamp) {
  const progress = transitionProgress(frame, ramp);
  return ramp.direction === 'in' ? progress : 1 - progress;
}

/** Spatial placement and visible region of one fitted composition layer. */
export function transitionLayerGeometry(
  progress: number,
  ramp: TransitionRamp,
  width: number,
  height: number,
) {
  const style = ramp.style;
  const incoming = ramp.direction === 'in';
  const alpha = incoming ? progress : 1 - progress;
  const canvas = { left: 0, top: 0, right: width, bottom: height };
  const layer = { x: 0, y: 0, scale: 1, alpha, clip: canvas };
  if (!style || style.kind === 'blur') return layer;
  if (style.kind === 'zoom')
    return {
      ...layer,
      scale: 1 + style.amount * (incoming ? 1 - progress : progress),
    };
  if (style.kind === 'dip-to-color')
    return { ...layer, alpha: Math.max(0, 2 * alpha - 1) };

  const horizontal = style.direction === 'left' || style.direction === 'right';
  const positive = style.direction === 'right' || style.direction === 'down';
  const size = horizontal ? width : height;
  if (style.kind === 'push' || (style.kind === 'slide' && incoming)) {
    const distance = (positive ? 1 : -1) * (incoming ? progress - 1 : progress);
    return { ...layer, [horizontal ? 'x' : 'y']: size * distance, alpha: 1 };
  }
  const edge = Math.round(size * progress);
  const boundary = positive ? edge : size - edge;
  const side =
    positive === incoming
      ? horizontal
        ? 'right'
        : 'bottom'
      : horizontal
        ? 'left'
        : 'top';
  const clip = { ...canvas, [side]: boundary };
  return {
    ...layer,
    clip,
    alpha: clip.right > clip.left && clip.bottom > clip.top ? 1 : 0,
  };
}
