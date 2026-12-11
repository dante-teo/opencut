import { expect, it } from 'vitest';
import { planBatchResources } from './video-batch.js';
const MiB = 1024 ** 2;
const host = { batchWorkers: 4, nativeBudgetBytes: 512 * MiB };
const options = Object.freeze({
  concurrency: 8,
  maxTemporaryBytes: 8193,
  processing: Object.freeze({ maxNativeBytes: 256 * MiB }),
});
it('divides the available budget across admitted jobs and bounds nested processing', () => {
  const plan = planBatchResources(10, options, host, 'normal');
  expect(plan.concurrency).toBe(4);
  expect(plan.limits).toEqual({
    maxTemporaryBytes: 2048,
    maxNativeBytes: 128 * MiB,
  });
  expect(plan.processing).toMatchObject({ ...plan.limits, concurrency: 1 });
  expect(plan.authoringHeapMb).toBe(128);
  expect(planBatchResources(2, options, host, 'unavailable').concurrency).toBe(
    2,
  );
});
it('reduces concurrency under pressure and stops on critical pressure', () => {
  const plan = planBatchResources(10, options, host, 'warning');
  expect(plan.concurrency).toBe(1);
  expect(plan.processing.maxNativeBytes).toBe(256 * MiB);
  expect(plan.authoringHeapMb).toBe(256);
  expect(() => planBatchResources(1, options, host, 'critical')).toThrow(
    /critical/,
  );
});
