import {
  motionEditSchema,
  validateTimelinePatch,
  runAudioOperation,
  patchVideoTimeline,
  saveMotionDefinition,
} from '@opencut/core/video';
import { withCommandCancellation } from './cancellation.js';
import {
  patchDestination,
  commandUsage,
  type CommandOptions,
} from './commands.js';
import { formatJson } from './format-json.js';
import { readJsonArgument, readParams } from './json-argument.js';
import { InlineEditSyntaxError, EditError, UsageError } from './usage.js';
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
  if (
    !edit ||
    (!graphic &&
      patchDestination.filter((key) => Boolean(values[key])).length !== 1)
  )
    throw new UsageError(commandUsage(command));
  await withCommandCancellation(async (signal) => {
    let input: unknown;
    try {
      input =
        !graphic && edit.trimStart().startsWith('{')
          ? (JSON.parse(edit) as unknown)
          : await readJsonArgument('edit', edit, signal);
    } catch (error) {
      if (error instanceof SyntaxError)
        throw new InlineEditSyntaxError(error.message);
      if (error instanceof Error && error.cause instanceof SyntaxError)
        throw new EditError(error.message, [
          { code: 'invalid_json', path: [], message: error.message },
        ]);
      throw error;
    }
    const parsed = validateEdit(input, graphic);
    if (!parsed.ok)
      throw new EditError(
        parsed.issues
          .map(
            ({ path, message }) => '--edit ' + path.join('.') + ': ' + message,
          )
          .join('\n'),
        parsed.issues,
      );
    if (parsed.kind === 'audio') {
      const { expectedRevisionId, stages } = parsed.data.operations[0];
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

function validateEdit(input: unknown, graphic: boolean) {
  if (!graphic) return validateTimelinePatch(input);
  const parsed = motionEditSchema.safeParse(input);
  return parsed.success
    ? { ok: true as const, kind: 'graphic' as const, data: parsed.data }
    : { ok: false as const, issues: parsed.error.issues };
}
