export * from './keyframes.js';
export * from './pitch-curves.js';
export * from './engineering-analysis.js';
export * from './motion.js';
export const maxTimelineClips = 128;
export const maxRenderedSubtitleCues = 512;
export * from './visual-group.js';
export * from './graphic-scene.js';
export type * from './three-scene.js';
export type * from './reactive-audio.js';
export * from './color-grade.js';

// Preserve processing state across cuts when only the saved bypass settings differ.
export function activeAudioChainKey(
  effects: readonly { type: string; enabled?: boolean | undefined }[] = [],
) {
  return JSON.stringify(
    effects.flatMap(({ enabled, ...settings }) =>
      enabled === false ? [] : [settings],
    ),
  );
}

export const roomEchoes = [
  { seconds: 0.029, gain: 0.45 },
  { seconds: 0.047, gain: 0.32 },
  { seconds: 0.071, gain: 0.23 },
] as const;

export interface SourceWindow {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Headless composition rules used by both FFmpeg and the browser preview. */
export interface VisualTransform {
  sourceWindow?: SourceWindow | undefined;
  crop?:
    { left: number; top: number; right: number; bottom: number } | undefined;
  x?: number | undefined;
  y?: number | undefined;
  scale?: number | undefined;
  opacity?: number | undefined;
  rotation?: number | undefined;
  fit?: 'contain' | 'cover' | 'stretch' | undefined;
}

export const DEFAULT_TEXT_FONT = 'Noto Sans SC';
export const DEFAULT_TEXT_SIZE = 48;

export interface TextLayer {
  content: string;
  canvasFill?: string | undefined;
  emphasis?: string[] | undefined;
  activeWord?: { from: number; to: number; phase: number } | undefined;
  activeWordStyle?:
    { color: string; background?: string | undefined } | undefined;
  embeddedFont?: string | null | undefined;
  fontFamily?: string | undefined;
  fontSize?: number | undefined;
  fontWeight?: number | undefined;
  color?: string | undefined;
  alignment?: 'left' | 'center' | 'right' | undefined;
  wrapWidth?: number | null | undefined;
  rotation?: number | undefined;
  stroke?: { color: string; width: number } | null | undefined;
  shadow?:
    { color: string; x: number; y: number; blur: number } | null | undefined;
  background?: { color: string; padding: number } | null | undefined;
}

export function scaleTextStyle<T extends Partial<TextLayer>>(
  style: T,
  factor: number,
): T {
  const { fontSize, wrapWidth, stroke, shadow, background } = style;
  return {
    ...style,
    ...(fontSize !== undefined && { fontSize: fontSize * factor }),
    ...(wrapWidth != null && { wrapWidth: wrapWidth * factor }),
    ...(stroke && { stroke: { ...stroke, width: stroke.width * factor } }),
    ...(shadow && {
      shadow: {
        ...shadow,
        x: shadow.x * factor,
        y: shadow.y * factor,
        blur: shadow.blur * factor,
      },
    }),
    ...(background && {
      background: { ...background, padding: background.padding * factor },
    }),
  };
}

export const canvasColorPattern =
  /^(?:#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?|transparent)$/;

/** H.264 has no alpha. Flatten a transparent canvas over black at export. */
export function opaqueCanvasColor(color: string): string {
  if (color === 'transparent') return '#000000';
  if (color.length === 7) return color;
  const alpha = parseInt(color.slice(7, 9), 16) / 255;
  return (
    '#' +
    [1, 3, 5]
      .map((i) =>
        Math.round(parseInt(color.slice(i, i + 2), 16) * alpha)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
}

export function fittingBox(width: number, height: number, scale = 1) {
  return {
    width: Math.max(2, Math.round((width * scale) / 2) * 2),
    height: Math.max(2, Math.round((height * scale) / 2) * 2),
  };
}

/**
 * Project pixels, top-left origin, centered fitting rectangle; positive x/y right/down.
 * sourceWidth/Height describe DISPLAY pixels (sample aspect and rotation applied).
 * FFmpeg's static scale/crop uses even pixel dimensions. Canvas motion can
 * sample continuous geometry so a small change is visible on every frame.
 */
export function visualGeometry(
  width: number,
  height: number,
  sourceWidth: number,
  sourceHeight: number,
  visual: VisualTransform = {},
  precision: 'even' | 'subpixel' = 'even',
) {
  const subpixel = precision === 'subpixel';
  const scale = visual.scale ?? 1;
  const box = subpixel
    ? { width: width * scale, height: height * scale }
    : fittingBox(width, height, scale);
  const fit = visual.fit ?? 'contain';
  const aspect = sourceWidth / sourceHeight;
  const even = (n: number) =>
    Math.max(2, (fit === 'cover' ? Math.ceil(n / 2) : Math.floor(n / 2)) * 2);
  const conform = (n: number) => (subpixel ? n : even(Math.round(n)));
  const scaledWidth =
    fit === 'stretch'
      ? box.width
      : conform(
          Math[fit === 'cover' ? 'max' : 'min'](box.width, box.height * aspect),
        );
  const scaledHeight =
    fit === 'stretch'
      ? box.height
      : conform(
          Math[fit === 'cover' ? 'max' : 'min'](box.height, box.width / aspect),
        );
  const layerWidth = fit === 'cover' ? box.width : scaledWidth;
  const layerHeight = fit === 'cover' ? box.height : scaledHeight;
  const grid = (n: number) => Math.floor(Math.trunc(n) / 2) * 2;
  const place = (n: number) => (subpixel ? n : grid(n));
  const cropX = place((scaledWidth - layerWidth) / 2);
  const cropY = place((scaledHeight - layerHeight) / 2);
  const x = place((width - layerWidth) / 2 + (visual.x ?? 0));
  const y = place((height - layerHeight) / 2 + (visual.y ?? 0));
  const angle = (((visual.rotation ?? 0) % 360) * Math.PI) / 180;
  const centerX = x + layerWidth / 2;
  const centerY = y + layerHeight / 2;
  const cos = Math.abs(Math.cos(angle));
  const sin = Math.abs(Math.sin(angle));
  const radiusX = (layerWidth * cos + layerHeight * sin) / 2;
  const radiusY = (layerWidth * sin + layerHeight * cos) / 2;
  return {
    x,
    y,
    angle,
    centerX,
    centerY,
    scaledWidth,
    scaledHeight,
    layerWidth,
    layerHeight,
    cropX,
    cropY,
    opacity: visual.opacity ?? 1,
    ...(visual.crop && { crop: visual.crop }),
    visible:
      (visual.opacity ?? 1) > 0 &&
      centerX - radiusX < width &&
      centerY - radiusY < height &&
      centerX + radiusX > 0 &&
      centerY + radiusY > 0,
  };
}

/** Browser-compatible SDR YUV matrix fallback for untagged sources. */
export function sourceColorMatrix(
  colorSpace: string | null | undefined,
  width: number,
  height: number,
  codec?: string | null,
): string {
  if (
    [
      'bt709',
      'bt470bg',
      'smpte170m',
      'smpte240m',
      'bt2020nc',
      'bt2020c',
    ].includes(colorSpace ?? '')
  )
    return colorSpace!;
  // Untagged VP9 uses BT.709 in Chromium even at SD resolutions.
  return codec === 'vp9' || width >= 1280 || height > 576 ? 'bt709' : 'bt601';
}

/** Exact source and timeline boundaries passed from the evaluator to the renderer. */
export interface RenderTimeMapping {
  timelineStart: { numerator: number; denominator: number };
  timelineEnd: { numerator: number; denominator: number };
  sourceIn: { numerator: number; denominator: number };
  sourceOut: { numerator: number; denominator: number };
  speed: { numerator: number; denominator: number };
}

/** Render and inspection must agree on whether a local clock origin was supplied. */
export function pictureRetiming({
  speed,
  sourceOriginNs,
  localSourceOriginNs,
}: Pick<RenderTimeMapping, 'speed'> & {
  sourceOriginNs: number;
  localSourceOriginNs?: number;
}) {
  return {
    ...speed,
    sourceOriginNs,
    ...(localSourceOriginNs !== undefined && { localSourceOriginNs }),
  };
}

/** Draw a fitted layer with the same crop, rotation pivot and alpha in both Canvas engines. */
export function drawMediaLayer<Image>(
  ctx: {
    save(): void;
    restore(): void;
    translate(x: number, y: number): void;
    rotate(angle: number): void;
    beginPath(): void;
    rect(x: number, y: number, width: number, height: number): void;
    clip(): void;
    globalAlpha: number;
    drawImage(
      image: Image,
      x: number,
      y: number,
      width: number,
      height: number,
    ): void;
  },
  image: Image,
  geometry: ReturnType<typeof visualGeometry>,
) {
  const {
    x,
    y,
    layerWidth,
    layerHeight,
    scaledWidth,
    scaledHeight,
    cropX,
    cropY,
    opacity,
  } = geometry;
  ctx.save();
  const { angle, centerX, centerY } = geometry;
  if (angle) {
    ctx.translate(centerX, centerY);
    ctx.rotate(angle);
    ctx.translate(-centerX, -centerY);
  }
  ctx.globalAlpha = opacity;
  ctx.beginPath();
  const { left = 0, top = 0, right = 0, bottom = 0 } = geometry.crop ?? {};
  ctx.rect(
    x + left * layerWidth,
    y + top * layerHeight,
    (1 - left - right) * layerWidth,
    (1 - top - bottom) * layerHeight,
  );
  ctx.clip();
  ctx.drawImage(image, x - cropX, y - cropY, scaledWidth, scaledHeight);
  ctx.restore();
}

/** Move a neutral text raster around the original text layout origin. */
export function transformTextLayer(
  ctx: {
    translate(x: number, y: number): void;
    rotate(angle: number): void;
    scale(x: number, y: number): void;
    globalAlpha: number;
  },
  width: number,
  height: number,
  visual: VisualTransform,
) {
  const { x = 0, y = 0, rotation = 0, scale = 1, opacity = 1 } = visual;
  ctx.globalAlpha = opacity;
  ctx.translate(width / 2 + x, height / 2 + y);
  ctx.rotate(((rotation % 360) * Math.PI) / 180);
  ctx.scale(scale, scale);
  ctx.translate(-width / 2, -height / 2);
}

export * from './transition.js';

export * from './render-quality.js';

export * from './professional-mix.js';

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function indexById<T extends { id: string }>(items: readonly T[]) {
  return new Map(items.map((item) => [item.id, item]));
}
export type * from './frame-provider.js';
