export class MediaError extends Error {
  override name = 'MediaError';
}

export function failMedia(message: string, options?: ErrorOptions): never {
  throw new MediaError(message, options);
}

export class RenderCancelledError extends MediaError {
  override name = 'RenderCancelledError';
  constructor() {
    super('Render cancelled.');
  }
}

export function checkRenderSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw new RenderCancelledError();
}

/** Inspect the cause first, then aggregate members in reverse order. */
export function findErrorCause<T extends Error>(
  error: unknown,
  matches: (error: Error) => error is T,
): T | undefined {
  const seen = new Set<Error>();
  const pending = [error];
  while (pending.length) {
    const current = pending.pop();
    if (!(current instanceof Error) || seen.has(current)) continue;
    if (matches(current)) return current;
    seen.add(current);
    if (current instanceof AggregateError)
      for (const detail of current.errors) pending.push(detail);
    pending.push(current.cause);
  }
}
