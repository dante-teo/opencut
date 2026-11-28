import {
  createExportReview,
  exportReviewMarksSchema,
  exportReviewNotesSchema,
  inspectExportReviewNotes,
} from '@opencut/core/video';
import { join } from 'node:path';
import { withCommandCancellation } from './cancellation.js';
import { commandUsage, type CommandOptions } from './commands.js';
import { readJsonArgument } from './json-argument.js';
import { UsageError } from './usage.js';

export async function runExportReview(
  command: 'review export' | 'review notes',
  file: string,
  values: CommandOptions,
) {
  const { output, marks, notes, against, json } = values;
  return withCommandCancellation(async (signal) => {
    if (command === 'review export') {
      if (!output?.trim()) throw new UsageError(commandUsage(command));
      const result = await createExportReview(file, {
        output,
        marks:
          marks === undefined
            ? undefined
            : exportReviewMarksSchema.parse(
                await readJsonArgument('marks', marks, signal),
              ),
        signal,
      });
      console.log(
        json
          ? JSON.stringify(result, null, 2)
          : 'Open ' + join(result.output, 'index.html'),
      );
      return;
    }
    const candidateReport = values['candidate-report'];
    if (!notes?.trim() || (candidateReport !== undefined && !against))
      throw new UsageError(commandUsage(command));
    const record = exportReviewNotesSchema.parse(
      await readJsonArgument('notes', notes, signal),
    );
    const result = await inspectExportReviewNotes(file, record, {
      against,
      candidateReport,
      signal,
    });
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(
        `Verified ${result.notes.length} notes for '${result.path}'.`,
      );
      for (const note of result.notes) {
        const status = 'status' in note ? ' (' + note.status + ')' : '';
        console.log(
          `${note.start}–${note.end}s [${note.reviewed}]${status} ${note.text}`,
        );
      }
    }
  });
}
