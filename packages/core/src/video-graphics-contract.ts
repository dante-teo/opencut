import { z } from 'zod';
import { timeSchema, type FrameRate, type RationalTime } from './time.js';
import { audioAnalysisSchema } from './graphic-audio-schema.js';
import { presetSceneSchema } from './scene-presets.js';
import { graphicSceneSchema } from './graphic-scene-schema.js';
import {
  intrinsicRangeSchema,
  threeSceneSchema,
} from './graphic-adapter-inputs.js';
import {
  entityIdSchema,
  entityNameSchema,
  graphicPropsSchema,
  relativeMediaPathSchema,
} from './project.js';

const axis = 3840;
const pixels = 3840 * 2160;
const dimension = z.int().positive().max(axis);
const graphicPath = (extension: RegExp, message: string) =>
  relativeMediaPathSchema.refine((path) => extension.test(path), message);

const motionBlur = z.strictObject({
  samples: z.int().min(2).max(12),
  shutterAngle: z.int().min(1).max(360),
});
export const exactGraphicSampling = {
  sampling: z.literal('exact').optional(),
  motionBlur: motionBlur.optional(),
};

const graphicLocation = z.strictObject({
  kind: z.literal('graphic'),
  recipe: z.never().optional(),
  freezeFrame: z.never().optional(),
  provenance: z.never().optional(),
  name: entityNameSchema.optional(),
  width: dimension.optional(),
  height: dimension.optional(),
});

export const externalGraphicsBackend = 'external-rgba-v1';

export const graphicTemplates = [
  'LowerThird',
  'StatisticCard',
  'BarChart',
  'Callout',
  'SectionCard',
] as const;
const resources = z.record(entityIdSchema, relativeMediaPathSchema).optional();
const durationFrames = z.int().positive();
export const graphicStaticRangesSchema = z
  .array(
    z.strictObject({
      startFrame: z.int().nonnegative(),
      endFrame: z.int().positive(),
    }),
  )
  .min(1)
  .max(32);
const fixedSampling = { motionBlur: motionBlur.optional() };
const animatedGraphic = graphicLocation.extend({ durationFrames, resources });

const animationParameters = z.record(
  entityIdSchema,
  z.enum(['string', 'number', 'boolean', 'json']),
);

export const graphicAnimationSchema = z.strictObject({
  version: z.literal(1),
  seed: z.int().nonnegative().max(0xffffffff).optional(),
  parameters: animationParameters.optional(),
});

export function validateAnimationProps(
  parameters: z.output<typeof animationParameters>,
  props: GraphicProps,
) {
  for (const key of Object.keys(props)) {
    if (!Object.hasOwn(parameters, key))
      throw new Error(`Unknown parameter '${key}'.`);
  }
  for (const [key, type] of Object.entries(parameters)) {
    if (
      !Object.hasOwn(props, key) ||
      (type !== 'json' && typeof props[key] !== type)
    )
      throw new Error(
        `Parameter '${key}' requires a default and must be a ${type} value.`,
      );
  }
}

const reactGraphic = graphicLocation
  .extend({
    renderer: z.literal('react'),
    path: graphicPath(/\.[jt]sx$/i, 'Expected a TSX or JSX component.'),
    durationFrames,
    props: graphicPropsSchema.optional(),
    resources,
    ...exactGraphicSampling,
    animation: graphicAnimationSchema.optional(),
    staticRanges: graphicStaticRangesSchema.optional(),
    audioAnalysis: audioAnalysisSchema.optional(),
  })
  .superRefine((asset, context) => {
    asset.staticRanges?.forEach(({ startFrame, endFrame }, i, ranges) => {
      if (
        startFrame < (ranges[i - 1]?.endFrame ?? 0) ||
        startFrame >= endFrame ||
        endFrame > asset.durationFrames
      )
        context.addIssue({
          code: 'custom',
          path: ['staticRanges', i],
          message:
            'Use ordered, non-overlapping, nonempty source frame ranges within the graphic duration.',
        });
    });
  });

const mediaFrames = z
  .record(
    entityIdSchema,
    z.strictObject({
      asset: entityIdSchema,
      offset: timeSchema.optional(),
    }),
  )
  .refine(
    (entries) => Object.keys(entries).length <= 2,
    'Choose up to two media-frame sources.',
  )
  .optional();

export const graphicAssetSchema = z.discriminatedUnion('renderer', [
  graphicLocation.extend({
    renderer: z.literal('svg'),
    fonts: z
      .record(
        entityIdSchema,
        graphicPath(/\.(ttf|otf)$/i, 'Expected a TTF or OTF font.'),
      )
      .refine(
        (fonts) => Object.keys(fonts).length <= 8,
        'Choose at most eight SVG font aliases.',
      )
      .optional(),
    path: graphicPath(/\.svg$/i, 'Expected an SVG file.'),
  }),
  reactGraphic,
  animatedGraphic.extend({
    renderer: z.literal('external'),
    path: relativeMediaPathSchema,
    props: graphicPropsSchema.optional(),
  }),
  animatedGraphic.extend({
    renderer: z.literal('provider'),
    path: graphicPath(/\.ts$/i, 'Expected a TypeScript frame provider.'),
    props: graphicPropsSchema.optional(),
  }),
  animatedGraphic.extend({
    renderer: z.literal('scene'),
    scene: z.union([graphicSceneSchema, presetSceneSchema]),
    mediaFrames,
    audioAnalysis: audioAnalysisSchema.optional(),
    path: z.never().optional(),
    ...fixedSampling,
  }),
  animatedGraphic.extend({
    renderer: z.literal('template'),
    template: z.enum(graphicTemplates),
    props: graphicPropsSchema.optional(),
    path: z.never().optional(),
  }),
  animatedGraphic.extend({
    renderer: z.literal('lottie'),
    path: graphicPath(/\.json$/i, 'Expected a Lottie JSON file.'),
    outOfRange: intrinsicRangeSchema.optional(),
    ...fixedSampling,
  }),
  animatedGraphic.extend({
    renderer: z.literal('three'),
    path: graphicPath(
      /\.glb$/i,
      'Expected a self-contained GLB file.',
    ).optional(),
    scene: threeSceneSchema,
    mediaFrames,
    ...fixedSampling,
  }),
]);

export type GraphicAssetDefinition = z.input<typeof graphicAssetSchema>;
export type GraphicProps = z.output<typeof graphicPropsSchema>;

export function graphicSurface(
  graphic: GraphicAssetDefinition,
  canvas: { width: number; height: number },
) {
  const width = dimension.parse(graphic.width ?? canvas.width);
  const height = dimension.parse(graphic.height ?? canvas.height);
  if (width * height > pixels)
    throw new RangeError(
      'A graphics surface may contain at most 3840 × 2160 pixels.',
    );
  return { width, height };
}

export function resolveGraphicProps(
  defaults?: GraphicProps,
  overrides?: GraphicProps,
): GraphicProps {
  return JSON.parse(
    JSON.stringify({ ...defaults, ...overrides }),
  ) as GraphicProps;
}

export function graphicFrameIndex(
  time: number | RationalTime,
  rate: FrameRate,
) {
  if (typeof time === 'number') return time;
  const ticks = BigInt(time.numerator) * BigInt(rate.numerator);
  const size = BigInt(time.denominator) * BigInt(rate.denominator);
  const frame = ticks / size;
  if (ticks % size || frame > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error(
      'Anime.js clip boundaries must land on whole project frames.',
    );
  return Number(frame);
}
