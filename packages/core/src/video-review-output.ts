import { withOutputScratch, withNewOutputDirectory } from '@opencut/media';
import { rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export async function writeReviewIndex(
  directory: string,
  manifest: object,
  html: string,
  signal?: AbortSignal,
) {
  await writeFile(
    join(directory, 'index.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    { signal },
  );
  await writeFile(join(directory, 'index.html'), html, { signal });
}

/** Reserve a new review directory while preparing its contents on the same filesystem. */
export async function publishReview<T extends object>(
  output: string,
  prefix: string,
  signal: AbortSignal | undefined,
  prepare: (stage: string) => Promise<{ manifest: T; html: string }>,
) {
  return withOutputScratch(dirname(output), prefix, (stage) =>
    withNewOutputDirectory(output, async () => {
      const { manifest, html } = await prepare(stage);
      await writeReviewIndex(stage, manifest, html, signal);
      signal?.throwIfAborted();
      await rename(stage, output);
      return { ...manifest, output };
    }),
  );
}
