import { readFile } from 'node:fs/promises';
import { UsageError } from './usage.js';

export async function readJsonArgument(
  flag: string,
  path: string,
  signal: AbortSignal,
): Promise<unknown> {
  try {
    return JSON.parse(
      await readFile(path, { encoding: 'utf8', signal }),
    ) as unknown;
  } catch (error) {
    signal.throwIfAborted();
    throw new UsageError(
      `--${flag}: Cannot read JSON file '${path}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

export function readParams(path: string | undefined, signal: AbortSignal) {
  return path === undefined
    ? undefined
    : readJsonArgument('params', path, signal);
}

export function optionalJsonReader(
  values: Record<string, unknown>,
  signal: AbortSignal,
) {
  return async <T>(flag: string, schema: { parse(value: unknown): T }) => {
    const path = values[flag];
    if (path === undefined) return undefined;
    if (typeof path !== 'string')
      throw new UsageError(`--${flag} requires a JSON file.`);
    return schema.parse(await readJsonArgument(flag, path, signal));
  };
}
