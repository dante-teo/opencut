import { z } from 'zod';
import {
  parameterized,
  VideoDefinitionError,
} from './video-authoring-result.js';
import type { ParameterizedVideo } from './video-authoring-result.js';
import type { VideoDefinition } from './video-definition.js';

export type VideoParameterValue =
  | string
  | number
  | boolean
  | null
  | readonly VideoParameterValue[]
  | VideoParameters;
export interface VideoParameters {
  readonly [key: string]: VideoParameterValue;
}
const parametersSchema = z.record(z.string(), z.json());

/** Zod builders for the strict parameter shape of a TypeScript definition. */
export const videoParams = z;

export function defineVideo(definition: VideoDefinition): VideoDefinition;
export function defineVideo<Shape extends z.ZodRawShape>(
  shape: Shape,
  compose: (
    params: z.output<z.ZodObject<Shape>>,
  ) => VideoDefinition | Promise<VideoDefinition>,
): ParameterizedVideo;
export function defineVideo<Shape extends z.ZodRawShape>(
  definition: VideoDefinition | Shape,
  compose?: (
    params: z.output<z.ZodObject<Shape>>,
  ) => VideoDefinition | Promise<VideoDefinition>,
): VideoDefinition | ParameterizedVideo {
  if (!compose) return definition as VideoDefinition;
  const schema = z.strictObject(definition as Shape);
  return {
    async [parameterized](value) {
      const result = await schema.safeParseAsync(value ?? {});
      if (!result.success) throw invalidParameters(result.error);
      const params = structuredClone(validateVideoParameters(result.data));
      return { value: await compose(result.data), params };
    },
  };
}

export function validateVideoParameters(value: unknown) {
  try {
    const result = parametersSchema.safeParse(value);
    if (!result.success) throw invalidParameters(result.error);
    // The author schema must see every input key, including keys ignored by JSON validation.
    return value as VideoParameters;
  } catch (error) {
    if (error instanceof VideoDefinitionError) throw error;
    throw new VideoDefinitionError('params: Expected a finite JSON object.', {
      cause: error,
    });
  }
}

function invalidParameters(error: z.ZodError) {
  return new VideoDefinitionError(
    error.issues
      .map(
        ({ path, message }) => [`params`, ...path].join('.') + ': ' + message,
      )
      .join('\n'),
  );
}
