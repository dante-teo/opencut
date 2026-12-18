import { timingGraphSchema } from './named-timing.js';
import { z } from 'zod';
import { VideoDefinitionError } from './video-authoring-result.js';
import { nativeKernels } from '@opencut/media/native-kernels';
import {
  assetSchema,
  clipSchema,
  entityIdSchema,
  graphicPropsSchema,
  markerSchema,
  relativeMediaPathSchema,
  settingsSchema,
  snapshotSchema,
  trackSchema,
} from './project.js';
import { authoredFrameRate, frameRateSchema, timeSchema } from './time.js';
import { textLayerSchema } from './text-style.js';
import {
  MAX_SUBTITLE_CUES,
  subtitleStyleSchema,
  subtitleTrackSchema,
} from './subtitles.js';
import { videoRecipeSchema } from './video-recipe-schema.js';
import { transitionSchema } from './transitions.js';
import { checkGraphicScene } from './graphic-scene-schema.js';
import {
  graphicAssetSchema,
  graphicFrameIndex,
} from './video-graphics-contract.js';
import { hashJson } from './video-integrity.js';
import { layoutAssertionsSchema } from './layout-assertion-schema.js';
import { audioProcessingSchema } from './audio-processing.js';

const frame = z.int().nonnegative();
const frameCount = z.int().positive();
const position = z.union([frame, timeSchema]);
const duration = z.union([frameCount, timeSchema]);
const fade = z.union([frameCount, clipSchema.shape.fadeIn.unwrap()]).optional();

const fontReference = { font: entityIdSchema.optional() };
const hasOneFont = ({
  font,
  embeddedFont,
}: {
  font?: string | undefined;
  embeddedFont?: string | null | undefined;
}) => font === undefined || embeddedFont === undefined;
const fontConflict = {
  path: ['font'],
  message: 'Specify either font or embeddedFont.',
};
const text = textLayerSchema
  .extend(fontReference)
  .refine(hasOneFont, fontConflict);
const subtitleStyle = subtitleStyleSchema
  .extend(fontReference)
  .refine(hasOneFont, fontConflict);
const subtitles = subtitleTrackSchema.extend({
  style: subtitleStyle,
  cues: z
    .array(
      subtitleTrackSchema.shape.cues.element.extend({
        style: subtitleStyle.optional(),
      }),
    )
    .max(MAX_SUBTITLE_CUES),
});

const clip = clipSchema
  .omit({
    assetId: true,
    graphicProps: true,
    text: true,
    trackId: true,
    timelineStart: true,
    sourceIn: true,
    sourceOut: true,
    fadeIn: true,
    fadeOut: true,
  })
  .extend({
    id: entityIdSchema.optional(),
    at: position,
    sourceIn: position.optional(),
    sourceOut: duration.optional(),
    duration: duration.optional(),
    fadeIn: fade,
    fadeOut: fade,
  });
const mediaClip = clip.extend({ asset: entityIdSchema });
const visualMediaClip = mediaClip.extend({
  props: graphicPropsSchema.optional(),
  propSpans: z
    .array(
      z.strictObject({
        startFrame: frame,
        endFrame: frameCount,
        props: graphicPropsSchema,
      }),
    )
    .min(1)
    .max(256)
    .optional(),
});
const textClip = clip.extend({ text });
const track = trackSchema.omit({ id: true, name: true, type: true }).extend({
  id: entityIdSchema.optional(),
  name: trackSchema.shape.name.optional(),
});
const visualOnlyTrack = track.omit({
  volume: true,
  muted: true,
  audioRole: true,
  audioBus: true,
  channelMode: true,
});
const mediaAsset = assetSchema
  .pick({ name: true, freezeFrame: true, provenance: true })
  .partial()
  .extend({
    path: relativeMediaPathSchema,
    kind: z.enum(['video', 'image', 'audio']),
    recipe: videoRecipeSchema.optional(),
    requireFullPicture: z.union([z.boolean(), z.literal('strict')]).optional(),
  })
  .refine((asset) => !asset.requireFullPicture || asset.kind === 'video', {
    path: ['requireFullPicture'],
    message: 'Full picture coverage requires a video asset.',
  });
const font = z.union([
  z.strictObject({ path: relativeMediaPathSchema }),
  z.strictObject({
    data: textLayerSchema.shape.embeddedFont.unwrap().unwrap(),
  }),
]);

export const videoDefinitionSchema = z.strictObject({
  audioProcessing: audioProcessingSchema.optional(),
  version: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  ...snapshotSchema.shape.metadata.partial().shape,
  canvas: settingsSchema.extend({
    frameRate: z.union([frameCount, frameRateSchema]),
  }),
  assets: z
    .record(entityIdSchema, z.union([mediaAsset, graphicAssetSchema]))
    .optional(),
  fonts: z.record(entityIdSchema, font).optional(),
  tracks: z.array(
    z.discriminatedUnion('type', [
      track.extend({
        type: z.literal('video'),
        clips: z.array(z.union([visualMediaClip, textClip])),
      }),
      track.extend({
        type: z.literal('audio'),
        clips: z.array(mediaClip),
      }),
      visualOnlyTrack.extend({
        type: z.literal('image'),
        clips: z.array(mediaClip),
      }),
      visualOnlyTrack.extend({
        type: z.literal('text'),
        clips: z.array(textClip),
      }),
    ]),
  ),
  subtitles: subtitles.optional(),
  layoutAssertions: layoutAssertionsSchema.optional(),
  transitions: z.array(transitionSchema).optional(),
  visualGroups: snapshotSchema.shape.visualGroups,
  timing: timingGraphSchema.optional(),
  markers: z.array(markerSchema).optional(),
  professionalMix: snapshotSchema.shape.professionalMix,
  musicComparison: snapshotSchema.shape.musicComparison,
});

export type VideoDefinition = z.input<typeof videoDefinitionSchema>;

export const videoDefinitionFormats = {
  typescript: { suffix: '.video.ts', authoringCode: true },
} as const;

export function isStillAsset(
  asset: NonNullable<VideoDefinition['assets']>[string] | undefined,
) {
  return (
    asset?.kind === 'image' ||
    (asset?.kind === 'graphic' && asset.renderer === 'svg')
  );
}

export function isVideoDefinitionPath(file: string) {
  return file.endsWith(videoDefinitionFormats.typescript.suffix);
}

export {
  defineVideo,
  validateVideoParameters,
  videoParams,
} from './video-authoring.js';
export {
  definitionLoadError,
  VideoDefinitionError,
} from './video-authoring-result.js';
export type { VideoParameters } from './video-authoring.js';

/** Qualify a local ID with its placement scopes for clips, transitions, or cues. */
export function videoId(scope: string, ...parts: string[]) {
  return [scope, ...parts]
    .map((part) => {
      const id = entityIdSchema.parse(part);
      return `${id.length}-${id}`;
    })
    .join('-');
}

export function parseVideoDefinition(value: unknown) {
  if (
    value &&
    typeof value === 'object' &&
    'assets' in value &&
    value.assets &&
    typeof value.assets === 'object'
  ) {
    for (const [id, asset] of Object.entries(value.assets)) {
      if (asset?.renderer !== 'scene') continue;
      try {
        checkGraphicScene(asset.scene);
      } catch (cause) {
        throw new VideoDefinitionError(
          `assets.${id}.scene: ${(cause as Error).message}`,
          { cause },
        );
      }
    }
  }
  const parsed = videoDefinitionSchema.safeParse(value);
  if (!parsed.success)
    throw new VideoDefinitionError(
      parsed.error.issues
        .map(
          ({ path, message }) =>
            `${path.length ? path.join('.') : 'Definition'}: ${message}`,
        )
        .join('\n'),
    );

  const definition = expandGraphicPropSpans(parsed.data);
  const graphics = Object.values(definition.assets ?? {}).flatMap((asset) =>
    asset.kind === 'graphic' ? [asset.renderer] : [],
  );
  if (graphics.some((renderer) => renderer !== 'react' && renderer !== 'svg')) {
    if (definition.version !== undefined && definition.version < 3)
      throw new VideoDefinitionError(
        'version: Built-in graphic assets require version 3.',
      );
    return { ...definition, version: 3 as const };
  }
  if (graphics.length && definition.version === 1)
    throw new VideoDefinitionError('version: Graphics require version 2 or 3.');
  if (graphics.length && definition.version === undefined)
    return { ...definition, version: 2 as const };
  return definition;
}

/** Each span becomes an independently keyed layer with the original source clock. */
function expandGraphicPropSpans(
  definition: z.output<typeof videoDefinitionSchema>,
) {
  const rate = authoredFrameRate(definition.canvas.frameRate);
  const transitionClips = new Set(
    definition.transitions?.flatMap((transition) =>
      transition.kind === 'cross-dissolve'
        ? [transition.from, transition.to]
        : [transition.clipId],
    ),
  );
  return {
    ...definition,
    tracks: definition.tracks.map((track, trackIndex) => {
      if (track.type !== 'video') return track;
      return {
        ...track,
        clips: track.clips.flatMap((clip, clipIndex) => {
          if (!('propSpans' in clip) || !clip.propSpans) return [clip];
          const { propSpans, ...placement } = clip;
          const { asset, id, at, sourceIn = 0, sourceOut } = placement;
          const graphic = definition.assets?.[asset];
          const location = `tracks.${trackIndex}.clips.${clipIndex}.propSpans`;
          if (
            graphic?.kind !== 'graphic' ||
            graphic.renderer !== 'react' ||
            !id ||
            sourceOut === undefined ||
            clip.duration !== undefined ||
            clip.speed ||
            clip.fadeIn ||
            clip.fadeOut ||
            clip.keyframes ||
            graphic.motionBlur ||
            transitionClips.has(id)
          )
            throw new VideoDefinitionError(
              `${location}: Use a React placement with a stable id, sourceOut, normal speed and no fades, keyframes, transitions or motion blur.`,
            );
          let start: number;
          let first: number;
          let end: number;
          try {
            start = graphicFrameIndex(at, rate);
            first = graphicFrameIndex(sourceIn, rate);
            end = graphicFrameIndex(sourceOut, rate);
          } catch (cause) {
            throw new VideoDefinitionError(
              `${location}: Placement boundaries must be on whole project frames.`,
              { cause },
            );
          }
          const frames = end - first;
          if (
            !Number.isSafeInteger(start + frames) ||
            frames <= 0 ||
            propSpans.some(
              ({ startFrame, endFrame }) =>
                startFrame >= endFrame || endFrame > frames,
            )
          )
            throw new VideoDefinitionError(
              `${location}: Each span must be nonempty and within the placement.`,
            );
          const parts = nativeKernels()
            .picturePartitions(propSpans, 0, frames)
            .map(({ startFrame, endFrame, active }) => {
              if (active.length > 1)
                throw new VideoDefinitionError(
                  `${location}: Spans must not overlap.`,
                );
              const scoped = propSpans[active[0]!];
              return {
                ...placement,
                ...(startFrame > 0 && {
                  id: `graphic-span-${hashJson([id, startFrame])}`,
                }),
                at: start + startFrame,
                sourceIn: first + startFrame,
                sourceOut: first + endFrame,
                props: scoped
                  ? { ...placement.props, ...scoped.props }
                  : placement.props,
              };
            });
          const timed = definition.timing?.entries.find(
            (entry) => entry.id === id,
          );
          if (timed && !('marker' in timed))
            timed.fragments = parts.slice(1).map((part) => part.id!);
          return parts;
        }),
      };
    }),
  };
}

export type ParsedVideoDefinition = ReturnType<typeof parseVideoDefinition>;
export type VideoAssetDefinition = z.output<typeof mediaAsset>;
