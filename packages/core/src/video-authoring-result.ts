import { errorMessage } from '@opencut/shared';
import type { VideoParameters } from './video-authoring.js';

export const parameterized = Symbol('videoParameters');

export interface ParameterizedVideo {
  [parameterized](value?: VideoParameters): Promise<ResolvedVideoDefinition>;
}

export interface ResolvedVideoDefinition {
  value: unknown;
  params?: VideoParameters;
}

export async function resolveVideoDefinition(
  value: unknown,
  params?: VideoParameters,
): Promise<ResolvedVideoDefinition> {
  if (value && typeof value === 'object' && parameterized in value)
    return (value as ParameterizedVideo)[parameterized](params);
  if (params !== undefined)
    throw new VideoDefinitionError(
      'params: This definition does not declare external parameters.',
    );
  return { value };
}

export class VideoDefinitionError extends Error {
  override name = 'VideoDefinitionError';
  readonly code = 'INVALID_VIDEO_DEFINITION';
}

export function failDefinition(message: string, options?: ErrorOptions): never {
  throw new VideoDefinitionError(message, options);
}

export function definitionLoadError(path: string, cause: unknown) {
  return new VideoDefinitionError(
    `Cannot load '${path}': ${errorMessage(cause)}`,
    { cause },
  );
}
