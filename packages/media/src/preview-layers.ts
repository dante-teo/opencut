import {
  DEFAULT_TEXT_SIZE,
  scaleTextStyle,
  scalePositionKeys,
} from '@opencut/shared';
import type { VideoTimelineOptions, VisualTimelineClip } from './render.js';

function scalePreviewLayer<T extends VisualTimelineClip>(
  clip: T,
  scale: number,
): T {
  const { x, y, animation } = clip;
  const text = clip.text && scaleTextStyle(clip.text, scale);
  return {
    ...clip,
    ...(x !== undefined && { x: x * scale }),
    ...(y !== undefined && { y: y * scale }),
    ...(text && {
      text: {
        ...text,
        fontSize: Math.max(1, text.fontSize ?? DEFAULT_TEXT_SIZE * scale),
      },
    }),
    ...(animation && {
      animation: {
        ...animation,
        keyframes: scalePositionKeys(animation.keyframes, scale),
      },
    }),
  };
}

type Layers = Pick<
  VideoTimelineOptions,
  | 'width'
  | 'height'
  | 'previewAtSize'
  | 'visualClips'
  | 'visualTransitions'
  | 'segments'
>;

/** Child ranges need authored positions even when this preview is scaled. */
export function previewLayers(
  options: Layers,
  outputWidth: number,
  outputHeight: number,
) {
  const { width: projectWidth, height: projectHeight } = options;
  const width = options.previewAtSize ? outputWidth : projectWidth;
  const height = options.previewAtSize ? outputHeight : projectHeight;
  const previewScale = options.previewAtSize
    ? Math.min(width / projectWidth, height / projectHeight)
    : 1;
  const authoredVisuals: VisualTimelineClip[] = options.visualClips ?? [];
  if (!options.visualClips && options.segments) {
    let cursor = 0;
    for (const segment of options.segments) {
      if (segment.kind !== 'gap')
        authoredVisuals.push({ ...segment, timelineStartFrame: cursor });
      cursor += segment.frameCount;
    }
  }
  const authoredTransitions = options.visualTransitions ?? [];
  const geometry = {
    width,
    height,
    previewScale,
    authoredVisuals,
    authoredTransitions,
  };
  if (previewScale === 1)
    return {
      ...geometry,
      visualClips: authoredVisuals,
      transitions: authoredTransitions,
    };

  const visualClips = authoredVisuals.map((clip) =>
    scalePreviewLayer(clip, previewScale),
  );
  const transitions = authoredTransitions.map((transition) => ({
    ...transition,
    layers: transition.layers.map((layer) => {
      const scaled = scalePreviewLayer(layer, previewScale);
      const { ramp } = layer;
      const { style } = ramp;
      if (style?.kind !== 'blur') return scaled;
      return {
        ...scaled,
        ramp: {
          ...ramp,
          style: { ...style, radius: style.radius * previewScale },
        },
      };
    }),
  }));
  return { ...geometry, visualClips, transitions };
}
