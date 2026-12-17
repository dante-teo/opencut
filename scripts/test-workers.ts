import { availableParallelism } from 'node:os';

// Both Vitest run and node --test reserve one CPU by default.
export function fileWorkers(
  kind: 'source' | 'built',
  cpus = availableParallelism(),
) {
  return Math.min(kind === 'source' ? 6 : 2, Math.max(1, cpus - 1));
}
