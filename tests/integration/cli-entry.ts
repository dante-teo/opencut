import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const cliEntry = fileURLToPath(
  new URL('../../apps/cli/dist/index.js', import.meta.url),
);

export function invokeCli(
  args: readonly string[],
  options: Pick<
    SpawnSyncOptions,
    'cwd' | 'timeout' | 'env' | 'killSignal' | 'maxBuffer'
  > = {},
) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    encoding: 'utf8',
    ...options,
  });
}

export const fastSoftware = [
  '--quality',
  'fast',
  '--encoder',
  'software',
] as const;

export const cachedDelivery = (output: string, cache: string) =>
  ['--output', output, '--recipe-cache', cache] as const;

export const verifyAgainst = (output: string, reference: string) =>
  ['verify', 'export', output, '--against', reference] as const;

export const renderTo = (definition: string, output: string) =>
  ['render', definition, '--output', output] as const;

export const previewFrame = (definition: string, frame: string) =>
  ['preview', 'frame', definition, '--frame', frame] as const;

export const recipeDependencies = (definition: string, cache: string) =>
  ['inspect', 'dependencies', definition, '--recipe-cache', cache] as const;
