import { z } from 'zod';
import { renderQualities } from '@opencut/shared';
import { beautyRecipeSchema, isActiveBeautyStep } from './beauty-schema.js';

const pixels = z.int().min(1).max(16384);
export const recipeFormatSchema = z.enum(['mov', 'mp4', 'png', 'wav', 'flac']);
const frameRate = {
  numerator: z.int().positive().max(120000),
  denominator: z.int().positive().max(120000).default(1),
};
const dimensions = { width: pixels, height: pixels };
const enhancementBackend = z.literal('videotoolbox').default('videotoolbox');
const interpolation = {
  ...frameRate,
  quality: z.enum(renderQualities).optional(),
  sceneThreshold: z.number().positive().max(100).default(8),
  sceneCuts: z.array(z.number().positive()).max(4096).default([]),
};

function recipeStep<T extends string, S extends z.ZodRawShape>(
  type: T,
  fields: S,
) {
  return z.strictObject({ type: z.literal(type), ...fields });
}

export const videoRecipeSchema = z
  .array(
    z.discriminatedUnion('type', [
      beautyRecipeSchema,
      recipeStep('trim', {
        start: z.number().nonnegative(),
        end: z.number().positive(),
        clock: z.literal('picture').optional(),
      }),
      recipeStep('crop', {
        x: z.int().nonnegative().max(16384),
        y: z.int().nonnegative().max(16384),
        ...dimensions,
      }),
      recipeStep('resize', {
        ...dimensions,
        method: z
          .enum(['bicubic', 'bilinear', 'lanczos', 'nearest'])
          .default('bicubic'),
      }),
      recipeStep('frameRate', frameRate),
      recipeStep('interpolateFrames', interpolation),
      recipeStep('smoothSlowMotion', {
        ...interpolation,
        speed: z.number().min(0.125).lt(1),
      }),
      recipeStep('superResolution', {
        backend: z.enum(['videotoolbox', 'swiftvr']).optional(),
        ...dimensions,
        quality: z.enum(renderQualities).optional(),
      }),
      recipeStep('denoise', {
        backend: enhancementBackend,
        strength: z.enum(['light', 'medium', 'strong']).default('medium'),
      }),
      recipeStep('extractAudio', {}),
      recipeStep('normalizeAudio', {
        targetLufs: z.number().min(-40).max(-10).default(-16),
      }),
      recipeStep('convert', {
        format: recipeFormatSchema,
      }),
    ]),
  )
  .min(1)
  .max(32)
  .superRefine((steps, ctx) => {
    for (const [index, step] of steps.entries())
      if (step.type === 'beauty' && isActiveBeautyStep(step) && index !== 0)
        ctx.addIssue({
          code: 'custom',
          path: [index],
          message:
            'Beauty must be the first media recipe step so its analysis uses the original source.',
        });
  });

export type VideoRecipe = z.input<typeof videoRecipeSchema>;
export type ResolvedVideoRecipe = z.output<typeof videoRecipeSchema>;
export type RecipeFormat = z.output<typeof recipeFormatSchema>;

export type EnhancementStep = Extract<
  ResolvedVideoRecipe[number],
  { type: 'superResolution' | 'denoise' }
>;

export function isEnhancementStep(
  step: ResolvedVideoRecipe[number],
): step is EnhancementStep {
  return step.type === 'superResolution' || step.type === 'denoise';
}

export type InterpolationStep = Extract<
  ResolvedVideoRecipe[number],
  { type: 'interpolateFrames' | 'smoothSlowMotion' }
>;

export function isInterpolationStep(
  step: ResolvedVideoRecipe[number],
): step is InterpolationStep {
  return step.type === 'interpolateFrames' || step.type === 'smoothSlowMotion';
}

export function inheritsRenderQuality(step: ResolvedVideoRecipe[number]) {
  return (
    (isInterpolationStep(step) || step.type === 'superResolution') &&
    step.quality === undefined
  );
}
