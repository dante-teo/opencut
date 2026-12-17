async function guarded<T>(signal: AbortSignal, step: () => Promise<T>) {
  const expired = () =>
    new Error('No scrub proxy appeared during the drag', {
      cause: signal.reason,
    });
  if (signal.aborted) throw expired();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(expired());
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const result = await Promise.race([step(), cancelled]);
    if (signal.aborted) throw expired();
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function dragUntilScrub(
  move: (offset: number) => Promise<void>,
  source: () => Promise<string>,
  signal = AbortSignal.timeout(5_000),
) {
  let offset = 0;
  for (;;) {
    offset = 1 - offset;
    await guarded(signal, () => move(offset));
    const src = await guarded(signal, source);
    if (src) return src;
  }
}
