import {
  orientedSource,
  resolveSourceWindow,
  SourceChangedError,
} from '@opencut/media';
import { dirname, resolve } from 'node:path';
import {
  visualGeometry,
  type VisualGroup,
  type VisualTransform,
} from '@opencut/shared';
import { compiledExecutionPlan, type CompiledVideo } from './video-compiler.js';
import type { inspectTimeline } from './inspection.js';
import { fingerprintFile } from './video-integrity.js';
import { originalRecipeTime } from './video-recipe.js';
import { videoInputIdentity } from './video-input.js';

export interface Point {
  x: number;
  y: number;
}

export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export const corners = ({ left, top, right, bottom }: Bounds): Point[] => [
  { x: left, y: top },
  { x: right, y: top },
  { x: right, y: bottom },
  { x: left, y: bottom },
];

export function bounds(points: readonly Point[]): Bounds {
  const xs = points.map(({ x }) => x);
  const ys = points.map(({ y }) => y);
  return {
    left: Math.min(...xs),
    right: Math.max(...xs),
    top: Math.min(...ys),
    bottom: Math.max(...ys),
  };
}

function clipEdge(
  points: Point[],
  axis: keyof Point,
  limit: number,
  inside: (v: number, limit: number) => boolean,
) {
  const out: Point[] = [];
  for (const [i, a] of points.entries()) {
    const b = points[(i + 1) % points.length]!;
    const aIn = inside(a[axis], limit);
    const bIn = inside(b[axis], limit);
    if (aIn) out.push(a);
    if (aIn !== bIn) {
      const t = (limit - a[axis]) / (b[axis] - a[axis]);
      out.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
    }
  }
  return out;
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

export function clipPolygon(points: Point[], area: Bounds) {
  let visible = clipEdge(points, 'x', area.left, (v, l) => v >= l);
  visible = clipEdge(visible, 'x', area.right, (v, l) => v <= l);
  visible = clipEdge(visible, 'y', area.top, (v, l) => v >= l);
  return clipEdge(visible, 'y', area.bottom, (v, l) => v <= l);
}

export function fittedOutline(geometry: ReturnType<typeof visualGeometry>) {
  const { x, y, layerWidth, layerHeight, angle, centerX, centerY } = geometry;
  const { left = 0, right = 0, top = 0, bottom = 0 } = geometry.crop ?? {};
  const x0 = x + layerWidth * left;
  const x1 = x + layerWidth * (1 - right);
  const y0 = y + layerHeight * top;
  const y1 = y + layerHeight * (1 - bottom);
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  return corners({ left: x0, right: x1, top: y0, bottom: y1 }).map((p) => ({
    x: centerX + (p.x - centerX) * cosine - (p.y - centerY) * sine,
    y: centerY + (p.x - centerX) * sine + (p.y - centerY) * cosine,
  }));
}

export function polygonArea(polygon: readonly Point[]) {
  return (
    Math.abs(
      polygon.reduce((sum, p, i) => {
        const q = polygon[(i + 1) % polygon.length]!;
        return sum + p.x * q.y - p.y * q.x;
      }, 0),
    ) / 2
  );
}

export function groupProjection(
  group: VisualGroup,
  width: number,
  height: number,
) {
  const w = Math.max(1, Math.round(width * (group.scale ?? 1)));
  const h = Math.max(1, Math.round(height * (group.scale ?? 1)));
  const sx = w / width;
  const sy = h / height;
  const left = (group.x ?? 0) + Math.round((width - w) / 2);
  const top = (group.y ?? 0) + Math.round((height - h) / 2);
  const cx = left + w / 2;
  const cy = top + h / 2;
  const angle = ((group.rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  function vector(x: number, y: number) {
    return { x: x * sx * cos - y * sy * sin, y: x * sx * sin + y * sy * cos };
  }
  function project(points: Point[]) {
    if (group.opacity === 0) return [];
    const clip = group.clip;
    const input = clip
      ? clipPolygon(points, {
          left: clip.x,
          top: clip.y,
          right: clip.x + clip.width,
          bottom: clip.y + clip.height,
        })
      : points;
    const rotated = input.map(({ x, y }) => {
      const delta = vector(x - width / 2, y - height / 2);
      return { x: cx + delta.x, y: cy + delta.y };
    });
    const area = {
      left: Math.max(0, left),
      top: Math.max(0, top),
      right: Math.min(width, left + w),
      bottom: Math.min(height, top + h),
    };
    if (area.right <= area.left || area.bottom <= area.top) return [];
    return clipPolygon(rotated, area);
  }
  function unproject({ x, y }: Point) {
    return {
      x: width / 2 + ((x - cx) * cos + (y - cy) * sin) / sx,
      y: height / 2 + ((y - cy) * cos - (x - cx) * sin) / sy,
    };
  }
  return { vector, project, unproject };
}

export function resolvePictureFraming(
  ...args: Parameters<typeof resolveVisiblePicture>
) {
  return resolveVisiblePicture(...args).framing;
}

export function resolveVisiblePicture(
  width: number,
  height: number,
  oriented: ReturnType<typeof orientedSource>,
  clipId: string,
  visual: VisualTransform,
  animated: boolean,
  group?: ReturnType<typeof groupProjection>,
) {
  const sourceWindow = resolveSourceWindow(
    oriented,
    clipId,
    visual.sourceWindow,
  );
  const g = visualGeometry(
    width,
    height,
    sourceWindow.width * oriented.sar,
    sourceWindow.height,
    visual,
    animated ? 'subpixel' : 'even',
  );
  const cosine = Math.cos(g.angle);
  const sine = Math.sin(g.angle);
  const outline = fittedOutline(g);
  const { left, right, top, bottom } = bounds(outline);
  const destinationBounds = {
    x: round(left),
    y: round(top),
    width: round(right - left),
    height: round(bottom - top),
  };
  const layer =
    g.opacity > 0
      ? clipPolygon(outline, {
          left: 0,
          top: 0,
          right: width,
          bottom: height,
        })
      : [];
  const visible = group ? group.project(layer) : layer;
  const polygon = visible.map((point) => {
    const { x, y } = group ? group.unproject(point) : point;
    const ux = g.centerX + (x - g.centerX) * cosine + (y - g.centerY) * sine;
    const uy = g.centerY - (x - g.centerX) * sine + (y - g.centerY) * cosine;
    return {
      x: round(
        sourceWindow.x +
          (sourceWindow.width * (ux - g.x + g.cropX)) / g.scaledWidth,
      ),
      y: round(
        sourceWindow.y +
          (sourceWindow.height * (uy - g.y + g.cropY)) / g.scaledHeight,
      ),
    };
  });
  return {
    visible,
    framing: {
      geometry: g,
      sourceWindow,
      destinationBounds,
      visibleSourceRegion: { polygon: polygonArea(polygon) > 0 ? polygon : [] },
    },
  };
}

export async function inspectTimelineFraming(
  video: CompiledVideo,
  report: ReturnType<typeof inspectTimeline>,
  signal?: AbortSignal,
  fingerprints = new Map<string, ReturnType<typeof fingerprintFile>>(),
) {
  const plan = await compiledExecutionPlan(video);
  const { width, height } = plan;
  const byId = new Map(plan.visualClips.map((clip) => [clip.clipId, clip]));
  const resolved = new Map(
    report.visualClips.flatMap((clip) => {
      const layer = byId.get(clip.id);
      if (!layer?.path || layer.graphic) return [];
      const source = plan.sourceMetadata.get(layer.path)?.video;
      if (!source) return [];
      const oriented = orientedSource(source);
      if (!oriented.width || !oriented.height) return [];
      const { sourceWindow, destinationBounds, visibleSourceRegion } =
        resolvePictureFraming(
          width,
          height,
          oriented,
          clip.id,
          clip.visual,
          !!clip.keyframes,
        );
      return [
        [
          clip.id,
          { sourceWindow, destinationBounds, visibleSourceRegion },
        ] as const,
      ];
    }),
  );
  const assetByClip = new Map(
    video.project.clips.map(({ id, assetId }) => [id, assetId]),
  );
  const pathByAsset = new Map<string, string>();
  for (const { clipId, path } of [...plan.visualClips, ...plan.audioClips]) {
    const assetId = assetByClip.get(clipId);
    if (assetId && path && !pathByAsset.has(assetId))
      pathByAsset.set(assetId, path);
  }
  const recipes = new Map(
    video.recipes.map((recipe) => [recipe.assetId, recipe]),
  );
  const directory = dirname(video.path);
  const sources = new Map(
    await Promise.all(
      [
        ...new Set(
          [...report.activeClips, ...report.visualClips].flatMap(
            ({ assetId }) => (assetId ? [assetId] : []),
          ),
        ),
      ].map(async (id) => {
        const asset = video.definition.assets?.[id];
        if (!asset || asset.kind === 'graphic') return [id, null] as const;
        const originalPath = resolve(directory, asset.path);
        signal?.throwIfAborted();
        const expected = video.sourceIdentity(originalPath);
        const key = expected ?? originalPath;
        let pending = fingerprints.get(key);
        if (!pending) {
          pending = fingerprintFile(originalPath, signal);
          fingerprints.set(key, pending);
        }
        const original = await pending;

        if (
          (expected && expected !== original.identity) ||
          original.identity !== videoInputIdentity(originalPath)
        )
          throw new SourceChangedError(
            originalPath,
            'timeline source inspection',
            expected ?? original.identity,
          );
        const processedPath = pathByAsset.get(id) ?? null;
        const metadata =
          processedPath && plan.sourceMetadata.get(processedPath);
        const steps = recipes.get(id)?.steps ?? [];
        return [
          id,
          {
            originalPath,
            fingerprint: { sha256: original.sha256, bytes: original.bytes },
            processedPath,
            metadata: metadata
              ? structuredClone({
                  video: metadata.video,
                  audio: metadata.audio,
                })
              : null,
            steps,
            sampleProvenance: {
              status: 'unavailable',
              reason: steps.length
                ? 'This recipe does not expose a source sample map.'
                : 'Inspection does not decode the source sample.',
            },
          },
        ] as const;
      }),
    ),
  );
  const annotate = (clip: (typeof report.visualClips)[number]) => {
    const framing = resolved.get(clip.id);
    const source = clip.assetId ? sources.get(clip.assetId) : undefined;
    return {
      ...clip,
      ...(framing && { framing }),
      ...(source && {
        source: {
          ...source,
          sourceTime: clip.sourceTime,
          originalSourceTime: originalRecipeTime(
            clip.sourceTime,
            clip.assetId ? recipes.get(clip.assetId) : undefined,
          ),
        },
      }),
    };
  };
  return {
    ...report,
    activeClips: report.activeClips.map(annotate),
    visualClips: report.visualClips.map(annotate),
  };
}
