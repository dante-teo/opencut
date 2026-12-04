import { availableParallelism, totalmem } from 'node:os';
import { expect, it, vi } from 'vitest';
import { hostRenderResources } from './host-resources.js';

vi.mock('node:os', () => ({
  availableParallelism: vi.fn(),
  totalmem: vi.fn(),
}));

vi.mock('./native-kernels.js', () => ({
  nativeKernels() {
    throw new Error('Engine addon unavailable.');
  },
}));

it.each([
  { parallelism: 3, memoryGiB: 7, batchWorkers: 2, recipeWorkers: 1 },
  { parallelism: 3, memoryGiB: 2, batchWorkers: 1, recipeWorkers: 1 },
  { parallelism: 1, memoryGiB: 7, batchWorkers: 1, recipeWorkers: 1 },
])(
  'keeps diagnostics usable on a $parallelism-core host with $memoryGiB GiB and no addon',
  (host) => {
    vi.mocked(availableParallelism).mockReturnValue(host.parallelism);
    vi.mocked(totalmem).mockReturnValue(host.memoryGiB * 1024 ** 3);
    expect(hostRenderResources()).toMatchObject({
      batchWorkers: host.batchWorkers,
      recipeWorkers: host.recipeWorkers,
    });
  },
);
