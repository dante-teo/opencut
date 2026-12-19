import { availableParallelism } from 'node:os';

export function fileWorkers(
  kind: 'source' | 'built',
  cpus = availableParallelism(),
) {
  return Math.min(kind === 'source' ? 6 : 2, Math.max(1, cpus - 1));
}
