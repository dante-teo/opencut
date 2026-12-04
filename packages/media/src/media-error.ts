export class MediaError extends Error {
  override name = 'MediaError';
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
