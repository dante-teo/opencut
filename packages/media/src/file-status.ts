export function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export function ifPresent<T>(result: Promise<T>) {
  return result.catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });
}
