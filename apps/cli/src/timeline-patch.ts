import {
  motionEditSchema,
  patchVideoTimeline,
  saveMotionDefinition,
  timelinePatchSchema,
} from '@opencut/core/video';
import { withCommandCancellation } from './cancellation.js';
import { commandUsage, type CommandOptions } from './commands.js';
import { formatJson } from './format-json.js';
import { readJsonArgument, readParams } from './json-argument.js';
import { UsageError } from './usage.js';
import { loadVideo } from './video.js';

export async function runTimelineEdit(
  command: 'timeline patch' | 'timeline edit-graphic',
  file: string,
  values: CommandOptions,
) {
  const { edit, output, component, json, 'dry-run': dryRun } = values;
  const graphic = command === 'timeline edit-graphic';
  if (graphic && (!edit?.trim() || !output?.trim()))
    throw new UsageError(`Usage: ${commandUsage(command)}`);
  if (!edit || (!graphic && Boolean(output) === Boolean(dryRun)))
    throw new UsageError(commandUsage(command));
  await withCommandCancellation(async (signal) => {
    const input = await readJsonArgument('edit', edit, signal);
    const parsed = graphic
      ? motionEditSchema.safeParse(input)
      : timelinePatchSchema.safeParse(input);
    if (!parsed.success)
      throw new UsageError(
        parsed.error.issues
          .map(({ path, message }) => `--edit ${path.join('.')}: ${message}`)
          .join('\n'),
      );
    const change = parsed.data;
    const load = async () =>
      loadVideo(file, {
        signal,
        params: await readParams(values.params, signal),
      });
    if ('operation' in change) {
      if ((change.operation === 'import') !== Boolean(component))
        throw new UsageError(
          '--component is required for an import edit and only applies to that operation.',
        );
      const path = await saveMotionDefinition(await load(), output!, change, {
        component,
        signal,
      });
      console.log(
        json
          ? JSON.stringify({ ok: true, path })
          : `Saved graphic revision: ${path}`,
      );
    } else {
      const result = await patchVideoTimeline(await load(), change, {
        output,
        signal,
      });
      console.log(formatJson({ ...result, dryRun: !!dryRun }));
    }
  });
}
