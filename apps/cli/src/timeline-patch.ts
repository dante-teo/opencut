import {
  motionEditSchema,
  audioPatchSchema,
  runAudioOperation,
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
    const input =
      !graphic && edit.trimStart().startsWith('{')
        ? (JSON.parse(edit) as unknown)
        : await readJsonArgument('edit', edit, signal);
    if (!graphic) {
      const audio = audioPatchSchema.safeParse(input);
      if (audio.success) {
        const { expectedRevisionId, stages } = audio.data.operations[0];
        const result = await runAudioOperation('revise', {
          definition: file,
          params: await readParams(values.params, signal),
          request: {
            version: 1,
            expectedRevisionId,
            stages,
            dryRun: Boolean(dryRun),
          },
          output,
          signal,
        });
        if (result.status !== 'complete') process.exitCode = 1;
        console.log(JSON.stringify(result));
        return;
      }
    }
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
      if (!result.ok) process.exitCode = 1;
      console.log(formatJson({ ...result, dryRun: !!dryRun }));
    }
  });
}
