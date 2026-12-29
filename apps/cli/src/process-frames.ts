import { processFrames } from '@opencut/media';
import { withCommandCancellation } from './cancellation.js';
import type { CommandOptions } from './commands.js';
import { UsageError } from './usage.js';

export async function runProcessFrames(values: CommandOptions) {
  const { input, output, json, progress, overwrite } = values;
  if (!input || !output || values['super-resolution'] !== '2')
    throw new UsageError(
      'process frames requires --input, --super-resolution 2 and --output.',
    );
  await withCommandCancellation(async (signal) => {
    const result = await processFrames(input, output, {
      signal,
      overwrite: !!overwrite,
      onProgress(event) {
        if (progress) process.stderr.write(JSON.stringify(event) + '\n');
      },
    });
    console.log(
      json
        ? JSON.stringify(result)
        : `Saved ${result.frames} frames at ${result.width}×${result.height} (${result.reused} reused) to ${output}`,
    );
  });
}
