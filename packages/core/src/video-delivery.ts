import {
  DEFAULT_TEXT_SIZE,
  scalePositionKeys,
  scaleTextStyle,
} from '@opencut/shared';
import { clipSourceTime } from './clip-timing.js';
import { effectiveSubtitleStyle } from './subtitles.js';
import type { TimelineClip } from './project.js';
import {
  authoredFrameRate,
  frameTime,
  subtractTimes,
  compareTimes,
} from './time.js';
import type { RationalTime } from './time.js';
import { resolveTransition } from './transitions.js';
import { maxVisualGroupBlur } from './visual-groups.js';
import { clipIdAt, trackIdResolver } from './video-compiler.js';
import {
  parseVideoDefinition,
  VideoDefinitionError,
  type ParsedVideoDefinition,
  type VideoAssetDefinition,
  type VideoDefinition,
} from './video-definition.js';

export interface Delivery4K60Options {
  /** IDs of video clips that need optical-flow interpolation. */
  interpolateShots?: readonly string[];
  /** Source asset IDs already at delivery cadence. They bypass recipe creation. */
  nativeSources?: readonly string[];
}

type AuthoredClip = ParsedVideoDefinition['tracks'][number]['clips'][number];
interface InterpolationShot {
  clip: Extract<AuthoredClip, { asset: string }>;
  asset: VideoAssetDefinition;
  source: TimelineClip;
  start: RationalTime;
  end: RationalTime;
}

/** Recompose a 16:9 or 9:16 definition on a 4K, 60 fps canvas. */
export function create4K60Delivery(
  approved: VideoDefinition,
  { interpolateShots = [], nativeSources = [] }: Delivery4K60Options = {},
): VideoDefinition {
  const definition = parseVideoDefinition(approved);
  const { canvas } = definition;
  const rate = authoredFrameRate(canvas.frameRate);
  const multiplier = (60 * rate.denominator) / rate.numerator;
  const portrait = canvas.height * 9 === canvas.width * 16;
  if (!portrait && canvas.width * 9 !== canvas.height * 16)
    throw new VideoDefinitionError(
      '4K60 delivery requires a 16:9 or 9:16 canvas.',
    );
  if (!Number.isSafeInteger(multiplier) || multiplier < 1)
    throw new VideoDefinitionError(
      '4K60 delivery requires a canvas frame rate that divides 60 so every cut stays on its approved time.',
    );
  const width = portrait ? 2160 : 3840;
  const height = portrait ? 3840 : 2160;
  const scale = width / canvas.width;
  const assets = (definition.assets ??= {});
  const native = new Set(nativeSources);
  for (const id of native) {
    const asset = Object.hasOwn(assets, id) && assets[id];
    if (!asset || asset.kind !== 'video' || asset.freezeFrame)
      throw new VideoDefinitionError(`Unknown timed video source '${id}'.`);
  }
  const pending = new Set(interpolateShots);
  const frameNumber = (value: number) => value * multiplier;
  if (definition.timing) {
    const graph = definition.timing;
    if (compareTimes(authoredFrameRate(graph.deliveryRate), rate) !== 0)
      throw new VideoDefinitionError('Timing delivery rate must match canvas.');
    graph.markerRate ??= graph.deliveryRate;
    graph.deliveryRate = 60;
    for (const entry of graph.entries) {
      const points =
        'marker' in entry ? [entry.marker] : [entry.start, entry.end];
      for (const point of points) {
        if (point?.clock !== 'delivery') continue;
        if ('fixed' in point) point.fixed = frameNumber(point.fixed);
        else if (point.offset !== undefined)
          point.offset = frameNumber(point.offset);
      }
      if ('duration' in entry && entry.duration?.clock === 'delivery')
        entry.duration.frames = frameNumber(entry.duration.frames);
    }
  }
  const position = <T extends number | RationalTime | undefined>(value: T) =>
    typeof value === 'number' ? frameNumber(value) : value;
  const time = (value: number | RationalTime) =>
    typeof value === 'number' ? frameTime(value, rate) : value;
  const resolveTrackId = trackIdResolver();
  const clips = new Map<string, TimelineClip>();
  const selected = new Map<string, InterpolationShot>();
  const pixels = (value: number | undefined) =>
    value === undefined ? undefined : value * scale;
  const offset = (value: number) => Math.round(value * scale);
  for (const track of definition.tracks) {
    const trackId = resolveTrackId(track);
    track.id = trackId;
    for (const clip of track.clips) {
      const start = time(clip.at);
      const id = clip.id ?? clipIdAt(trackId, start);
      clip.id = id;
      const authoredOut = clip.sourceOut ?? clip.duration;
      if ('asset' in clip && authoredOut !== undefined) {
        const sourceIn = time(clip.sourceIn ?? 0);
        const sourceOut = time(authoredOut);
        const source = {
          id,
          trackId,
          timelineStart: start,
          sourceIn,
          sourceOut,
          speed: clip.speed,
        };
        clips.set(id, source);
        const asset = Object.hasOwn(assets, clip.asset) && assets[clip.asset];
        if (pending.delete(id)) {
          if (
            track.type !== 'video' ||
            clip.sourceOut === undefined ||
            !asset ||
            asset.kind !== 'video' ||
            asset.freezeFrame
          )
            throw new VideoDefinitionError(
              `Clip '${id}' must be a timed video shot to interpolate.`,
            );
          if (native.has(clip.asset))
            throw new VideoDefinitionError(
              `Clip '${id}' uses native source '${clip.asset}' and was also selected for interpolation.`,
            );
          if (asset.recipe?.some(({ type }) => type === 'beauty'))
            throw new VideoDefinitionError(
              `Clip '${id}' uses an asset-specific beauty recipe. Apply shot interpolation in that asset's recipe.`,
            );
          selected.set(id, {
            clip,
            asset,
            source,
            start: sourceIn,
            end: sourceOut,
          });
        }
      }
      clip.at = position(clip.at);
      clip.sourceIn = position(clip.sourceIn);
      clip.sourceOut = position(clip.sourceOut);
      clip.duration = position(clip.duration);
      if (typeof clip.fadeIn === 'number')
        clip.fadeIn = frameNumber(clip.fadeIn);
      if (typeof clip.fadeOut === 'number')
        clip.fadeOut = frameNumber(clip.fadeOut);
      if (clip.visual) {
        clip.visual.x = pixels(clip.visual.x);
        clip.visual.y = pixels(clip.visual.y);
      }
      if (clip.keyframes)
        clip.keyframes = scalePositionKeys(clip.keyframes, scale);
      if ('text' in clip)
        clip.text = scaleTextStyle(
          {
            ...clip.text,
            fontSize: clip.text.fontSize ?? DEFAULT_TEXT_SIZE,
            wrapWidth: clip.text.wrapWidth,
          },
          scale,
        );
    }
  }
  if (pending.size)
    throw new VideoDefinitionError(
      `Unknown interpolation shot IDs: ${[...pending].join(', ')}.`,
    );

  for (const transition of definition.transitions ?? []) {
    const targetFrames = frameNumber(transition.frames);
    if (transition.kind === 'cross-dissolve') {
      if (
        Math.floor(transition.frames / 2) * multiplier !==
        Math.floor(targetFrames / 2)
      )
        throw new VideoDefinitionError(
          `Transition '${transition.id}' needs an even frame count to preserve its cut window at 60 fps.`,
        );
      if (selected.has(transition.from) || selected.has(transition.to)) {
        const window = resolveTransition(transition, clips, rate);
        for (const { clip } of window.layers) {
          const range = selected.get(clip.id);
          if (!range) continue;
          const start = clipSourceTime(clip, window.start);
          const end = clipSourceTime(clip, window.end);
          if (compareTimes(start, range.start) < 0) range.start = start;
          if (compareTimes(end, range.end) > 0) range.end = end;
        }
      }
      if (transition.style?.kind === 'blur') transition.style.radius *= scale;
    }
    transition.frames = targetFrames;
  }
  const used = new Set([
    ...Object.keys(assets),
    ...clips.keys(),
    ...definition.tracks.map(({ id }) => id),
    ...(definition.transitions ?? []).map(({ id }) => id),
    ...(definition.markers ?? []).map(({ id }) => id),
  ]);
  for (const { clip, asset, source, start, end } of selected.values()) {
    const prefix = `${clip.asset}-4k60`;
    let assetId = prefix;
    for (let suffix = 2; used.has(assetId); suffix++)
      assetId = `${prefix}-${suffix}`;
    used.add(assetId);
    clip.asset = assetId;
    clip.sourceIn = subtractTimes(source.sourceIn, start);
    clip.sourceOut = subtractTimes(source.sourceOut, start);
    const recipe: NonNullable<VideoAssetDefinition['recipe']> = [
      ...(asset.recipe ?? []),
      {
        type: 'trim',
        clock: 'picture',
        start: start.numerator / start.denominator,
        end: end.numerator / end.denominator,
      },
      {
        type: 'interpolateFrames',
        numerator: 60,
        denominator: 1,
        sceneCuts: [],
        sceneThreshold: 8,
      },
    ];
    const derived = { ...asset, recipe };
    delete derived.requireFullPicture;
    assets[assetId] = derived;
  }
  for (const asset of Object.values(assets)) {
    if (asset.kind !== 'graphic') continue;
    const constrained =
      asset.renderer === 'three' ||
      ('motionBlur' in asset && !!asset.motionBlur);
    if (constrained) {
      asset.width ??= canvas.width;
      asset.height ??= canvas.height;
    } else {
      if (asset.width !== undefined) asset.width = offset(asset.width);
      if (asset.height !== undefined) asset.height = offset(asset.height);
      if (
        asset.renderer === 'scene' &&
        'children' in asset.scene &&
        scale !== 1
      ) {
        asset.scene.children = [
          {
            type: 'group',
            id: 'delivery-scale',
            origin: [0, 0],
            scaleX: scale,
            scaleY: scale,
            children: asset.scene.children,
          },
        ];
      }
    }
    if (asset.renderer !== 'svg')
      asset.durationFrames = frameNumber(asset.durationFrames);
    if (asset.renderer === 'react') {
      for (const range of asset.staticRanges ?? []) {
        range.startFrame = frameNumber(range.startFrame);
        range.endFrame = frameNumber(range.endFrame);
      }
    }
  }
  if (definition.subtitles) {
    const { style, cues } = definition.subtitles;
    const { fontSize, stroke, y } = effectiveSubtitleStyle({
      settings: { ...canvas, frameRate: rate },
      subtitles: definition.subtitles,
    });
    const scaleSubtitleStyle = (current: typeof style) =>
      scaleTextStyle(
        { ...current, x: pixels(current.x), y: pixels(current.y) },
        scale,
      );
    definition.subtitles = {
      style: scaleSubtitleStyle({ ...style, fontSize, stroke, y }),
      cues: cues.map((cue) =>
        cue.style ? { ...cue, style: scaleSubtitleStyle(cue.style) } : cue,
      ),
    };
  }
  const visualGroups = definition.visualGroups?.map((group) => {
    const { clip, x, y } = group;
    return {
      ...group,
      ...(x !== undefined && { x: offset(x) }),
      ...(y !== undefined && { y: offset(y) }),
      blur: pixels(group.blur),
      backdropBlur: pixels(group.backdropBlur),
      ...(clip && {
        clip: {
          x: offset(clip.x),
          y: offset(clip.y),
          width: offset(clip.x + clip.width) - offset(clip.x),
          height: offset(clip.y + clip.height) - offset(clip.y),
        },
      }),
    };
  });
  const unsupportedBlur = visualGroups?.flatMap((group) =>
    (['blur', 'backdropBlur'] as const).flatMap((effect) => {
      const requested = group[effect];
      return requested !== undefined && requested > maxVisualGroupBlur
        ? [
            `Visual group '${group.id}' ${effect} scales to ${requested} px (limit ${maxVisualGroupBlur} px). Use an authored value at or below ${maxVisualGroupBlur / scale} px for a weaker delivery effect, or pre-render the blur into the picture.`,
          ]
        : [];
    }),
  );
  if (unsupportedBlur?.length)
    throw new VideoDefinitionError(unsupportedBlur.join('\n'));
  const layoutAssertions = definition.layoutAssertions?.map((assertion) => ({
    ...assertion,
    tolerance: assertion.tolerance * scale,
    ...(assertion.kind === 'bottom-center' && {
      bottom: assertion.bottom * scale,
    }),
    ...(assertion.kind === 'upper-left' && {
      left: assertion.left * scale,
      top: assertion.top * scale,
    }),
    ...(assertion.kind === 'inside' &&
      assertion.insets && {
        insets: {
          top: assertion.insets.top * scale,
          right: assertion.insets.right * scale,
          bottom: assertion.insets.bottom * scale,
          left: assertion.insets.left * scale,
        },
      }),
  }));
  return parseVideoDefinition({
    ...definition,
    canvas: {
      ...canvas,
      width,
      height,
      frameRate: 60,
      durationFrames: position(canvas.durationFrames),
    },
    ...(definition.markers && {
      markers: definition.markers.map((marker) => ({
        ...marker,
        frame: frameNumber(marker.frame),
      })),
    }),
    ...(visualGroups && { visualGroups }),
    ...(layoutAssertions && { layoutAssertions }),
  });
}
