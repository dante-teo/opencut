import { audioPatchSchema } from './audio-processing.js';
import { timelinePatchSchema } from './video-timeline-patch.js';

export function validateTimelinePatch(input: unknown) {
  const audio =
    typeof input === 'object' &&
    input !== null &&
    'operations' in input &&
    Array.isArray(input.operations) &&
    input.operations[0]?.operation === 'audio-processing';
  const parsed = audio
    ? { kind: 'audio' as const, ...audioPatchSchema.safeParse(input) }
    : { kind: 'timeline' as const, ...timelinePatchSchema.safeParse(input) };
  if (!parsed.success)
    return {
      ok: false as const,
      issues: parsed.error.issues.map((issue) => {
        const { path, code, message } = issue;
        return {
          path,
          code,
          message,
          ...(code === 'unrecognized_keys' && { keys: issue.keys }),
          ...(path[0] === 'operations' &&
            typeof path[1] === 'number' && { operationIndex: path[1] }),
        };
      }),
    };
  return parsed.kind === 'audio'
    ? { ok: true as const, kind: parsed.kind, data: parsed.data }
    : { ok: true as const, kind: parsed.kind, data: parsed.data };
}
