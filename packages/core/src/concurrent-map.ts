export async function concurrentMap<T, R>(
  items: readonly T[],
  limit: number,
  visit: (item: T) => Promise<R>,
) {
  const results = new Array<R>(items.length);
  const jobs = items.entries();
  let failure: { index: number; error: unknown } | undefined;
  async function worker() {
    for (const [index, item] of jobs) {
      if (failure) return;
      try {
        results[index] = await visit(item);
      } catch (error) {
        recordFailure(index, error);
        return;
      }
    }
  }
  function recordFailure(index: number, error: unknown) {
    if (!failure || index < failure.index) failure = { index, error };
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  if (failure) throw failure.error;
  return results;
}
