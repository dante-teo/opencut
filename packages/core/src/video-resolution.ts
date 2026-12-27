import { orientedSource } from '@opencut/media';
import { evaluateVisual, indexById } from '@opencut/shared';
import {
  type Point,
  bounds,
  groupProjection,
  polygonArea,
  resolveVisiblePicture,
} from './timeline-framing.js';
import { frameTime } from './time.js';
import type { CompiledVideo } from './video-compiler.js';

type Size = { width: number; height: number };
type Plan = Awaited<ReturnType<CompiledVideo['resolveRender']>>;
const round = (value: number) => Math.round(value * 1e6) / 1e6;

function extent(points: readonly Point[], x: number, y: number) {
  if (!points.length) return { width: 0, height: 0 };
  const { left, right, top, bottom } = bounds(points);
  return {
    width: round((right - left) * x),
    height: round((bottom - top) * y),
  };
}

type ResolutionVideo = Pick<
  CompiledVideo,
  'project' | 'recipes' | 'definition'
>;

export function indexVideoSources(video: ResolutionVideo) {
  return {
    clips: indexById(video.project.clips),
    recipes: new Map(video.recipes.map((recipe) => [recipe.assetId, recipe])),
  };
}

function ordinaryResize(recipe: CompiledVideo['recipes'][number] | undefined) {
  let x = 1;
  let y = 1;
  if (recipe?.originalSize) {
    let { width, height } = recipe.originalSize;
    for (const { parameters, media } of recipe.steps) {
      if (!media.width || !media.height) continue;
      if (parameters.type === 'resize') {
        x = Math.max(1, (x * media.width) / width);
        y = Math.max(1, (y * media.height) / height);
      }
      width = media.width;
      height = media.height;
    }
  }
  return { x, y };
}

export function videoResolutionReport(
  video: ResolutionVideo,
  plan: Plan,
  output: Size,
  pending?: ReadonlyMap<string, string>,
  { clips, recipes } = indexVideoSources(video),
) {
  const { width, height, frameRate } = plan;
  const fps = frameRate.numerator / frameRate.denominator;
  const dx = output.width / width;
  const dy = output.height / height;
  const groups = new Map(
    (plan.visualGroups ?? []).flatMap((group) => {
      const projection = groupProjection(group, width, height);
      return group.tracks.map(
        (track) =>
          [track, { projection, matte: group.matte === track }] as const,
      );
    }),
  );
  const videoResolution = [];
  const warnings: string[] = [];
  for (const layer of plan.visualClips) {
    if (!layer.path || layer.graphic || !layer.frameCount) continue;
    const { clipId, timelineStartFrame: startFrame, frameCount } = layer;
    const assetId = clips.get(clipId)?.assetId;
    if (!assetId || video.definition.assets?.[assetId]?.kind !== 'video')
      continue;
    const group = layer.trackId ? groups.get(layer.trackId) : undefined;
    if (group?.matte) continue;
    const recipe = recipes.get(assetId);
    const resize = ordinaryResize(recipe);
    const endFrame = startFrame + frameCount;
    const base = {
      assetId,
      clipId,
      startFrame,
      endFrame,
      ...(recipe && {
        originalSize: recipe.originalSize,
        resizeScale: resize,
        processing: recipe.steps.map((s) => s.parameters.type),
      }),
    };
    const stream = plan.sourceMetadata.get(layer.path)?.video;
    const isPending = pending?.has(layer.path);
    if (!stream?.width || !stream.height) {
      videoResolution.push({
        ...base,
        status: isPending ? ('pending' as const) : ('unknown' as const),
      });
      continue;
    }
    const sourceSize = orientedSource(stream);
    const measure = (frame: number) =>
      measureResolution(
        frame,
        layer,
        sourceSize,
        plan,
        dx,
        dy,
        resize,
        group?.projection,
      );
    const initial = measure(startFrame);
    const upscales = upscaleIntervals(
      initial,
      endFrame,
      fps,
      layer.animation ? 1 : frameCount,
      measure,
    );
    for (const interval of upscales)
      warnings.push(upscaleWarning(assetId, clipId, interval, !!isPending));
    videoResolution.push({
      ...base,
      status: isPending ? ('pending' as const) : ('resolved' as const),
      sourceSize,
      initial,
      upscales,
    });
  }
  return { videoResolution, warnings };
}

function measureResolution(
  frame: number,
  layer: Plan['visualClips'][number],
  sourceSize: ReturnType<typeof orientedSource>,
  { width, height, frameRate }: Plan,
  dx: number,
  dy: number,
  resize: { x: number; y: number },
  group?: ReturnType<typeof groupProjection>,
) {
  const {
    visible,
    framing: {
      geometry: g,
      sourceWindow,
      visibleSourceRegion: { polygon },
    },
  } = resolveVisiblePicture(
    width,
    height,
    sourceSize,
    layer.clipId,
    evaluateVisual(
      layer,
      layer.animation?.keyframes,
      frameTime(frame, frameRate),
      layer.animation?.start,
    ),
    !!layer.animation,
    group,
  );
  const x = g.scaledWidth / sourceWindow.width;
  const y = g.scaledHeight / sourceWindow.height;
  const cos = Math.cos(g.angle);
  const sin = Math.sin(g.angle);
  const horizontal = group?.vector(cos, sin) ?? { x: cos, y: sin };
  const vertical = group?.vector(-sin, cos) ?? { x: -sin, y: cos };
  const sx = x * Math.hypot(dx * horizontal.x, dy * horizontal.y);
  const sy = y * Math.hypot(dx * vertical.x, dy * vertical.y);
  return {
    frame,
    effectiveSource: extent(polygon, 1 / resize.x, 1 / resize.y),
    outputCoverage: extent(visible, dx, dy),
    canvasFraction: round(polygonArea(visible) / (width * height)),
    compositionScale: {
      x: round(x * Math.hypot(horizontal.x, horizontal.y)),
      y: round(y * Math.hypot(vertical.x, vertical.y)),
    },
    deliveryScale: { x: round(sx * resize.x), y: round(sy * resize.y) },
  };
}

type Sample = ReturnType<typeof measureResolution>;
const scale = (s: Sample) => Math.max(s.deliveryScale.x, s.deliveryScale.y);
type UpscaleInterval = {
  startFrame: number;
  endFrame: number;
  startSeconds: number;
  endSeconds: number;
  peak: Sample;
};

function upscaleIntervals(
  initial: Sample,
  endFrame: number,
  fps: number,
  stride: number,
  measure: (frame: number) => Sample,
) {
  const intervals: UpscaleInterval[] = [];
  let startFrame = initial.frame;
  let peak: Sample | undefined;
  function finish(endFrame: number) {
    if (peak && endFrame - startFrame >= fps) {
      intervals.push({
        startFrame,
        endFrame,
        startSeconds: startFrame / fps,
        endSeconds: endFrame / fps,
        peak,
      });
    }
    peak = undefined;
  }
  for (let frame = initial.frame; frame < endFrame; frame += stride) {
    const sample = frame === initial.frame ? initial : measure(frame);
    if (sample.canvasFraction >= 0.9 && scale(sample) > 1.05) {
      if (!peak) startFrame = frame;
      if (!peak || scale(sample) > scale(peak)) peak = sample;
    } else if (peak) finish(frame);
  }
  finish(endFrame);
  return intervals;
}

function upscaleWarning(
  assetId: string,
  clipId: string,
  { startSeconds, endSeconds, peak }: UpscaleInterval,
  predicted: boolean,
) {
  const size = (s: Size) => Math.round(s.width) + '×' + Math.round(s.height);
  const { x, y } = peak.deliveryScale;
  const factor =
    x === y
      ? x.toFixed(2) + '×'
      : x.toFixed(2) + '× horizontal, ' + y.toFixed(2) + '× vertical';
  const estimate = predicted ? 'Estimated from pending recipe. ' : '';
  return `VIDEO_UPSCALED: ${estimate}Asset '${assetId}' (${clipId}) [${startSeconds.toFixed(3)}, ${endSeconds.toFixed(3)}) s: ${size(peak.effectiveSource)} → ${size(peak.outputCoverage)} (peak ${factor}). Check the delivery source if unintended.`;
}
