import { createRenderVisualSampler } from '@opencut/media/native-kernels';
import {
  orientedSource,
  findSourceChange,
  RenderCancelledError,
  rasterizeTextLayer,
  resolveSourceWindow,
} from '@opencut/media';
import type { VisualTimelineClip } from '@opencut/media';
import {
  transitionLayerGeometry,
  transitionProgress,
  usesLayerTransform,
  visualGeometry,
} from '@opencut/shared';
import type { TransitionRamp, VisualGroup } from '@opencut/shared';
import type {
  LayoutReview,
  ParsedLayoutAssertion,
} from './layout-assertion-schema.js';
import { compiledExecutionPlan, type CompiledVideo } from './video-compiler.js';
import { frameTime } from './time.js';
import {
  bounds,
  corners,
  clipPolygon,
  fittedOutline,
} from './timeline-framing.js';
import type { Bounds, Point } from './timeline-framing.js';

type Plan = Awaited<ReturnType<typeof compiledExecutionPlan>>;
type TransitionLayer = NonNullable<
  Plan['visualTransitions']
>[number]['layers'][number];
interface Layout {
  bounds: Bounds | null;
  panel?: Bounds;
  glyphs?: Bounds;
  clippedInk?: { actualBounds: Bounds; expectedBounds: Bounds };
  outline?: Point[];
  reason?: string;
  hiddenByAnimation?: boolean;
  offscreenBounds?: Bounds;
}

function place(x: number, y: number, scale: number, angle: number) {
  const cos = Math.cos(angle) * scale;
  const sin = Math.sin(angle) * scale;
  return (p: Point) => ({
    x: x + p.x * cos - p.y * sin,
    y: y + p.x * sin + p.y * cos,
  });
}

function visible(
  box: Bounds | undefined,
  width: number,
  height: number,
): box is Bounds {
  return (
    !!box &&
    box.left < width &&
    box.top < height &&
    box.right > 0 &&
    box.bottom > 0
  );
}

async function resolveLayout(
  plan: Plan,
  clip: VisualTimelineClip,
  frame: number,
  groups: ReadonlyMap<string, VisualGroup>,
  evaluateVisual: ReturnType<typeof createRenderVisualSampler>,
  signal?: AbortSignal,
  ramp?: TransitionRamp,
  advisory = false,
): Promise<Layout> {
  const { width, height, frameRate } = plan;
  const visual = evaluateVisual(
    clip,
    clip.animation?.keyframes,
    frameTime(frame, frameRate),
    clip.animation?.start,
  );
  const group = groups.get(clip.trackId ?? '');
  const canvas = { left: 0, top: 0, right: width, bottom: height };
  const rampGeometry =
    ramp &&
    transitionLayerGeometry(
      transitionProgress(frame, ramp),
      ramp,
      width,
      height,
    );
  if (rampGeometry?.alpha === 0)
    return { bounds: null, hiddenByAnimation: true };
  if (visual.opacity === 0 || group?.opacity === 0)
    return {
      bounds: null,
      reason: 'invisible',
      ...(visual.opacity === 0 &&
        clip.animation?.keyframes.opacity?.length &&
        group?.opacity !== 0 && { hiddenByAnimation: true }),
    };
  if (group && (group.matte || group.blur))
    return { bounds: null, reason: 'unsupported-group-geometry' };
  let clippedInk: Layout['clippedInk'];
  function position(points: Point[], applyRamp = true, ink = false) {
    function cropPoints(vertices: Point[], box: Bounds) {
      if (
        ink &&
        !clippedInk &&
        vertices.some(
          ({ x, y }) =>
            x < box.left - 1e-9 ||
            x > box.right + 1e-9 ||
            y < box.top - 1e-9 ||
            y > box.bottom + 1e-9,
        )
      )
        clippedInk = { actualBounds: bounds(vertices), expectedBounds: box };
      return clipPolygon(vertices, box);
    }
    if (applyRamp && rampGeometry) {
      const { x, y, scale, clip } = rampGeometry;
      const transform = place(
        x + ((1 - scale) * width) / 2,
        y + ((1 - scale) * height) / 2,
        scale,
        0,
      );
      points = cropPoints(points.map(transform), clip);
    }
    if (!group) return points;
    const crop = group.clip;
    points = cropPoints(
      points,
      crop
        ? {
            left: crop.x,
            top: crop.y,
            right: crop.x + crop.width,
            bottom: crop.y + crop.height,
          }
        : canvas,
    );
    const w = Math.max(1, Math.round(width * (group.scale ?? 1)));
    const h = Math.max(1, Math.round(height * (group.scale ?? 1)));
    const offsetX = Math.trunc((group.x ?? 0) + Math.round((width - w) / 2));
    const offsetY = Math.trunc((group.y ?? 0) + Math.round((height - h) / 2));
    const transform = place(
      w / 2,
      h / 2,
      1,
      ((group.rotation ?? 0) * Math.PI) / 180,
    );
    const rotated = points.map(({ x, y }) =>
      transform({ x: (x * w) / width - w / 2, y: (y * h) / height - h / 2 }),
    );
    return cropPoints(rotated, { left: 0, top: 0, right: w, bottom: h }).map(
      ({ x, y }) => ({ x: x + offsetX, y: y + offsetY }),
    );
  }
  if (clip.text) {
    const raster = await rasterizeTextLayer(
      width,
      height,
      clip.text,
      {},
      signal,
      advisory ? 'measure' : true,
    ).catch((error: unknown) => {
      signal?.throwIfAborted();
      if (
        !advisory ||
        findSourceChange(error) ||
        error instanceof RenderCancelledError ||
        (error instanceof Error && error.name === 'AbortError')
      )
        throw error;
      return null;
    });
    signal?.throwIfAborted();
    if (!raster)
      return { bounds: null, reason: 'text-measurement-unavailable' };
    const anchorX = width / 2 + (visual.x ?? 0);
    const anchorY = height / 2 + (visual.y ?? 0);
    const scale = visual.scale ?? 1;
    const rotation = Math.PI / 180;
    const text = place(0, 0, 1, (clip.text.rotation ?? 0) * rotation);
    const layer = place(
      anchorX,
      anchorY,
      scale,
      (visual.rotation ?? 0) * rotation,
    );
    const box = (rectangles: readonly Bounds[], ink = false) => {
      const points = rectangles.flatMap((rectangle) =>
        position(
          corners(rectangle).map((point) => layer(text(point))),
          true,
          ink,
        ),
      );
      return points.length ? bounds(points) : undefined;
    };
    const panel = raster.panel && box([raster.panel]);
    const glyphs = raster.ink && box(raster.ink, advisory);
    const canvasPoints =
      clip.text.canvasFill &&
      (advisory || raster.png) &&
      !/^transparent$|^#[\da-f]{6}00$/i.test(clip.text.canvasFill)
        ? position(
            corners(canvas).map((point) =>
              usesLayerTransform(clip.rotation, !!clip.animation)
                ? layer({ x: point.x - width / 2, y: point.y - height / 2 })
                : point,
            ),
          )
        : undefined;
    const rect = canvasPoints?.length
      ? bounds(canvasPoints)
      : (panel ?? glyphs);
    return {
      bounds: visible(rect, width, height) ? rect : null,
      ...(panel && { panel }),
      ...(glyphs && { glyphs }),
      ...(clippedInk && { clippedInk }),
    };
  }
  const source = plan.sourceMetadata.get(clip.path)?.video;
  const size = clip.graphic ?? (source && orientedSource(source));
  if (!size) return { bounds: null, reason: 'missing-source-geometry' };
  const region = resolveSourceWindow(size, clip.clipId, clip.sourceWindow);
  const sar = 'sar' in size ? size.sar : 1;
  const geometry = visualGeometry(
    width,
    height,
    region.width * sar,
    region.height,
    visual,
    clip.animation ? 'subpixel' : 'even',
  );
  const fitted = fittedOutline(geometry);
  const outline = position(fitted);
  const rect = outline.length >= 3 ? bounds(outline) : undefined;
  if (visible(rect, width, height)) return { bounds: rect, outline };
  // Skip a layer only when the transition itself put it out of view.
  if (rampGeometry) {
    const authored = position(fitted, false);
    if (authored.length >= 3 && visible(bounds(authored), width, height))
      return { bounds: null, hiddenByAnimation: true };
  }
  return rect ? { bounds: null, offscreenBounds: rect } : { bounds: null };
}

const centerX = ({ left, right }: Bounds) => (left + right) / 2;
const centerY = ({ top, bottom }: Bounds) => (top + bottom) / 2;
const move = ({ left, right, top, bottom }: Bounds, x: number, y: number) => ({
  left: left + x,
  right: right + x,
  top: top + y,
  bottom: bottom + y,
});

/** Maximum perpendicular distance of any canvas corner outside the fitted polygon. */
function uncovered(canvas: Bounds, outline: Point[]) {
  return Math.max(
    0,
    ...corners(canvas).flatMap((point) =>
      outline.map(({ x, y }, index) => {
        const next = outline[(index + 1) % outline.length]!;
        const dx = next.x - x;
        const dy = next.y - y;
        const length = Math.hypot(dx, dy);
        return length > 0
          ? (dy * (point.x - x) - dx * (point.y - y)) / length
          : 0;
      }),
    ),
  );
}

type Measurement = {
  expectedBounds: Bounds | null;
  actualBounds: Bounds | null;
  deviationPixels: number | null;
  referenceBounds?: Bounds;
  reason?: string;
};

const missingSegment = {
  expectedBounds: null,
  actualBounds: null,
  deviationPixels: null,
  reason: 'no-matching-visible-segment',
};

function measure(
  assertion: ParsedLayoutAssertion,
  layout: Layout,
  reference: Layout,
): Measurement {
  const actual =
    assertion.kind === 'glyphs-centered'
      ? (layout.glyphs ?? null)
      : layout.bounds;
  const expected =
    assertion.kind === 'glyphs-centered'
      ? (layout.panel ?? null)
      : reference.bounds;
  if (!actual || !expected || !layout.bounds)
    return {
      actualBounds: actual,
      expectedBounds: expected,
      deviationPixels: null,
      reason:
        layout.reason ??
        reference.reason ??
        (assertion.kind === 'glyphs-centered'
          ? 'missing-panel-or-glyphs'
          : 'invisible'),
    };
  let box = expected;
  let deviation: number;
  switch (assertion.kind) {
    case 'covers-canvas':
      if (!layout.outline)
        return {
          actualBounds: actual,
          expectedBounds: expected,
          deviationPixels: null,
          reason: 'coverage-requires-media-or-graphic',
        };
      deviation = uncovered(expected, layout.outline);
      break;
    case 'inside': {
      const inset = assertion.insets;
      box = {
        left: expected.left + (inset?.left ?? 0),
        top: expected.top + (inset?.top ?? 0),
        right: expected.right - (inset?.right ?? 0),
        bottom: expected.bottom - (inset?.bottom ?? 0),
      };
      if (box.left > box.right || box.top > box.bottom)
        return {
          actualBounds: actual,
          expectedBounds: box,
          deviationPixels: null,
          reason: 'insets-exceed-reference-bounds',
        };
      deviation = Math.max(
        0,
        box.left - actual.left,
        box.top - actual.top,
        actual.right - box.right,
        actual.bottom - box.bottom,
      );
      break;
    }
    default: {
      const dx =
        assertion.kind === 'upper-left'
          ? expected.left + assertion.left - actual.left
          : centerX(expected) - centerX(actual);
      const dy =
        assertion.kind === 'bottom-center'
          ? expected.bottom - assertion.bottom - actual.bottom
          : assertion.kind === 'upper-left'
            ? expected.top + assertion.top - actual.top
            : centerY(expected) - centerY(actual);
      box = move(actual, dx, dy);
      deviation = Math.max(Math.abs(dx), Math.abs(dy));
    }
  }
  return {
    actualBounds: actual,
    expectedBounds: box,
    deviationPixels: deviation,
    ...(assertion.kind === 'glyphs-centered' && { referenceBounds: expected }),
  };
}

export interface LayoutCheck extends Measurement {
  assertionId: string;
  objectId: string | null;
  frame: number | null;
  framesChecked: number;
  tolerancePixels: number;
  required: boolean;
  passed: boolean;
}

/** Check every active project frame and report the worst frame per resolved segment. */
export async function inspectVideoLayout(
  video: CompiledVideo,
  options: { burnSubtitles?: boolean; signal?: AbortSignal | undefined } = {},
) {
  const { signal, burnSubtitles = true } = options;
  const checks: LayoutCheck[] = [];
  const assertions = video.layoutAssertions;
  if (!assertions?.length) return { ok: true, checks };
  const plan = await compiledExecutionPlan(video);
  const canvas = {
    bounds: { left: 0, top: 0, right: plan.width, bottom: plan.height },
  };
  const clips = plan.visualClips.filter(
    (clip) => burnSubtitles || !clip.subtitle,
  );
  const tracks = new Map(
    video.project.clips.map(({ id, trackId }) => [id, trackId] as const),
  );
  const { active, objectId, transitionRanges, transitionAt, resolve } =
    layoutSampler(plan, signal);
  for (const assertion of assertions) {
    signal?.throwIfAborted();
    const { target, required, tolerance, id } = assertion;
    const selected = clips.filter((clip) =>
      'clip' in target
        ? objectId(clip) === target.clip
        : 'track' in target
          ? tracks.get(clip.clipId) === target.track
          : clip.subtitle,
    );
    const references =
      'against' in assertion && assertion.against !== undefined
        ? clips.filter((clip) => objectId(clip) === assertion.against)
        : null;
    // A static reference can change which bounds apply only when a segment starts or ends.
    const referenceBoundaries = references?.some(
      (clip) => clip.animation || transitionRanges.has(clip.clipId),
    )
      ? undefined
      : (references ?? [])
          .flatMap((clip) => [
            clip.timelineStartFrame,
            clip.timelineStartFrame + clip.frameCount,
          ])
          .sort((a, b) => a - b);
    const defaults = { assertionId: id, required, tolerancePixels: tolerance };
    if (!selected.length) {
      checks.push({
        ...defaults,
        objectId:
          'clip' in target
            ? target.clip
            : 'track' in target
              ? target.track
              : null,
        frame: null,
        framesChecked: 0,
        passed: false,
        ...missingSegment,
      });
      continue;
    }
    for (const clip of selected) {
      let worst: { frame: number; result: Measurement } | undefined;
      let framesChecked = 0;
      const transitions = transitionRanges.get(clip.clipId) ?? [];
      const start = Math.min(
        clip.timelineStartFrame,
        ...transitions.map(({ ramp }) => ramp.startFrame),
      );
      const end = Math.min(
        plan.frameCount,
        Math.max(
          clip.timelineStartFrame + clip.frameCount,
          ...transitions.map(({ ramp }) => ramp.endFrame),
        ),
      );
      const staticTarget = !clip.animation && !transitions.length;
      let boundary = 0;
      for (let frame = start, step = 1; frame < end; frame += step) {
        if (staticTarget && referenceBoundaries) {
          while (
            boundary < referenceBoundaries.length &&
            referenceBoundaries[boundary]! <= frame
          )
            boundary++;
          step = Math.min(end, referenceBoundaries[boundary] ?? end) - frame;
        }
        signal?.throwIfAborted();
        if (!active(clip, frame) && !transitionAt(clip, frame)) continue;
        const layout = await resolve(clip, frame);
        if (layout.hiddenByAnimation) continue;
        const reference = references?.find(
          (clip) => active(clip, frame) || transitionAt(clip, frame),
        );
        const against = reference
          ? await resolve(reference, frame)
          : references
            ? { bounds: null, reason: 'reference-not-visible' }
            : canvas;
        const result = measure(assertion, layout, against);
        if (
          !worst ||
          (result.deviationPixels ?? Infinity) >
            (worst.result.deviationPixels ?? Infinity)
        )
          worst = { frame, result };
        framesChecked += step;
      }
      checks.push({
        ...defaults,
        objectId: objectId(clip),
        frame: worst?.frame ?? null,
        framesChecked,
        passed:
          worst?.result.deviationPixels != null &&
          worst.result.deviationPixels <= tolerance + 1e-9,
        ...(worst?.result ?? missingSegment),
      });
    }
  }
  return {
    ok: checks.every(({ required, passed }) => !required || passed),
    checks,
  };
}

export class VideoLayoutError extends Error {
  override name = 'VideoLayoutError';
  readonly code = 'LAYOUT_ASSERTION_FAILED';

  constructor(readonly layout: Awaited<ReturnType<typeof inspectVideoLayout>>) {
    super('Required video layout assertions failed.');
  }
}

function layoutSampler(plan: Plan, signal?: AbortSignal, advisory = false) {
  const sampleVisual = createRenderVisualSampler();
  const groups = new Map(
    plan.visualGroups?.flatMap((group) =>
      group.tracks.map((track) => [track, group] as const),
    ),
  );
  const transitionRanges = new Map<string, TransitionLayer[]>();
  for (const transition of plan.visualTransitions ?? []) {
    for (const layer of transition.layers) {
      const ranges = transitionRanges.get(layer.clipId) ?? [];
      ranges.push(layer);
      transitionRanges.set(layer.clipId, ranges);
    }
  }
  const active = (clip: VisualTimelineClip, frame: number) =>
    frame >= clip.timelineStartFrame &&
    frame < clip.timelineStartFrame + clip.frameCount;
  const objectId = (clip: VisualTimelineClip) =>
    clip.subtitleCueId ?? clip.clipId;
  const staticLayouts = new Map<VisualTimelineClip, Promise<Layout>>();
  const transitionAt = (clip: VisualTimelineClip, frame: number) =>
    transitionRanges.get(clip.clipId)?.find((layer) => active(layer, frame));
  function resolve(clip: VisualTimelineClip, frame: number): Promise<Layout> {
    const transition = transitionAt(clip, frame);
    if (transition)
      return resolveLayout(
        plan,
        transition,
        frame,
        groups,
        sampleVisual,
        signal,
        transition.ramp,
        advisory,
      );
    if (clip.animation)
      return resolveLayout(
        plan,
        clip,
        frame,
        groups,
        sampleVisual,
        signal,
        undefined,
        advisory,
      );
    let layout = staticLayouts.get(clip);
    if (!layout) {
      layout = resolveLayout(
        plan,
        clip,
        frame,
        groups,
        sampleVisual,
        signal,
        undefined,
        advisory,
      );
      staticLayouts.set(clip, layout);
    }
    return layout;
  }
  return { active, objectId, transitionRanges, transitionAt, resolve };
}

interface LayoutIssue {
  clipId: string;
  reason: string;
  classification: 'confirmed' | 'heuristic' | 'unavailable';
  startFrame: number;
  endFrame: number;
  evidence: Record<string, unknown>;
}

/** Sample the project at actual delivery timestamps, not at nominal output FPS. */
export async function reviewLayout(
  plan: Plan | undefined,
  intent: LayoutReview,
  n: number,
  projectFrame: (i: number) => number,
  signal: AbortSignal,
  burn = true,
) {
  const issues: LayoutIssue[] = [];
  const missing = (clipId: string) =>
    issues.push({
      clipId,
      reason: 'object-metadata-unavailable',
      classification: 'unavailable',
      startFrame: 0,
      endFrame: n,
      evidence: {},
    });
  if (!plan) {
    for (const id of intent.clipIds.length ? intent.clipIds : ['*'])
      missing(id);
    return issues;
  }
  const { active, objectId, resolve, transitionAt, transitionRanges } =
    layoutSampler(plan, signal, true);
  const targets = plan.visualClips.filter(
    (c) =>
      (burn || !c.subtitle) &&
      ((c.text && !c.text.canvasFill) ||
        c.graphic ||
        intent.clipIds.includes(objectId(c))),
  );
  for (const id of intent.clipIds)
    if (!targets.some((c) => objectId(c) === id)) missing(id);
  if (
    !targets.length &&
    !issues.length &&
    (!plan.visualClips.length ||
      plan.visualClips.some((c) => !c.text?.canvasFill))
  )
    missing('*');
  const canvas = {
    bounds: { left: 0, top: 0, right: plan.width, bottom: plan.height },
  };
  function deliveryFrame(start: number) {
    let low = 0,
      high = n;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (projectFrame(mid) < start) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  for (const clip of targets) {
    const clipId = objectId(clip);
    const last = new Map<string, LayoutIssue>();
    const layers = [clip, ...(transitionRanges.get(clip.clipId) ?? [])];
    const from = deliveryFrame(
      Math.min(...layers.map((c) => c.timelineStartFrame)),
    );
    const to = deliveryFrame(
      Math.max(...layers.map((c) => c.timelineStartFrame + c.frameCount)),
    );
    for (let i = from; i < to; i++) {
      signal.throwIfAborted();
      const frame = projectFrame(i);
      if (!active(clip, frame) && !transitionAt(clip, frame)) continue;
      const within = (r: { startFrame: number; endFrame: number }) =>
        r.startFrame <= i && i < r.endFrame;
      function emit(
        reason: string,
        classification: LayoutIssue['classification'],
        evidence: Record<string, unknown>,
        key = reason,
      ) {
        const previous = last.get(key);
        if (previous?.endFrame === i) {
          previous.endFrame++;
          return;
        }
        const issue = {
          clipId,
          reason,
          classification,
          startFrame: i,
          endFrame: i + 1,
          evidence,
        };
        if (issues.length >= 4096)
          throw new RangeError(
            'Too many layout findings. Review fewer objects or a shorter excerpt.',
          );
        issues.push(issue);
        last.set(key, issue);
      }
      const layout = await resolve(clip, frame);
      if (layout.hiddenByAnimation || layout.reason === 'invisible') continue;
      const offscreen = intent.offscreen.some(
        (r) => r.clipId === clipId && within(r),
      );
      if (layout.clippedInk && !offscreen)
        emit('clipped-text', 'confirmed', layout.clippedInk);
      const rect =
        layout.panel ??
        layout.glyphs ??
        layout.bounds ??
        layout.offscreenBounds;
      if (!rect) {
        if (layout.clippedInk) continue;
        emit('object-metadata-unavailable', 'unavailable', {
          reason: layout.reason,
        });
        continue;
      }
      if (
        clip.text &&
        !clip.text.canvasFill &&
        !layout.glyphs &&
        !layout.clippedInk
      )
        emit('glyph-bounds-unavailable', 'unavailable', { actualBounds: rect });
      const inside = (bounds: Bounds, insets?: LayoutReview['insets']) =>
        measure(
          {
            id: 'review',
            kind: 'inside',
            target: { clip: clipId },
            required: false,
            tolerance: 0,
            insets,
          },
          { bounds },
          canvas,
        );
      const boxes =
        layout.panel && layout.glyphs ? [layout.panel, layout.glyphs] : [rect];
      if (!offscreen) {
        const safe = boxes
          .map((box) => inside(box, intent.insets))
          .reduce((a, b) =>
            (b.deviationPixels ?? 0) > (a.deviationPixels ?? 0) ? b : a,
          );
        if (safe.deviationPixels === null)
          emit('invalid-safe-area', 'unavailable', { ...safe });
        else if (safe.deviationPixels > 1e-9)
          emit('outside-safe-area', 'confirmed', { ...safe });
        if (layout.glyphs && !layout.clippedInk) {
          const ink = inside(layout.glyphs);
          if ((ink.deviationPixels ?? 0) > 1e-9)
            emit('clipped-text', 'confirmed', { ...ink });
        }
      }
      for (const region of intent.protectedRegions) {
        if (
          !within(region) ||
          intent.permittedOverlaps.some(
            (r) => r.clipId === clipId && r.regionId === region.id && within(r),
          )
        )
          continue;
        const hit = boxes.find(
          (rect) =>
            rect.left < region.right &&
            rect.right > region.left &&
            rect.top < region.bottom &&
            rect.bottom > region.top,
        );
        if (hit)
          emit(
            'possible-obstruction',
            'heuristic',
            { actualBounds: hit, region },
            'region:' + region.id,
          );
      }
    }
  }
  return issues;
}
