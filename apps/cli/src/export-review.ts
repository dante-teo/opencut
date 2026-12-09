import { formatJson } from './format-json.js';
import {
  createExportReview,
  exportReviewMarksSchema,
  exportReviewNotesSchema,
  exportSourceMappingSchema,
  inspectExportReviewNotes,
} from '@opencut/core/video';
import { join } from 'node:path';
import { withCommandCancellation } from './cancellation.js';
import { commandUsage, type CommandOptions } from './commands.js';
import {
  optionalJsonReader,
  readJsonArgument,
  readParams,
} from './json-argument.js';
import { readMixControls } from './mix-options.js';
import { parseProcessingControls } from './recipe-options.js';
import { loadVideo } from './video.js';
import { UsageError } from './usage.js';

export async function runExportReview(
  command: 'review export' | 'review notes',
  file: string,
  values: CommandOptions,
) {
  const { output, notes, against, json } = values;
  return withCommandCancellation(async (signal) => {
    if (command === 'review export') {
      const { definition, 'source-mapping': sourceMapping } = values;
      if (!output?.trim() || (sourceMapping !== undefined && !definition))
        throw new UsageError(commandUsage(command));
      const read = optionalJsonReader(values, signal);
      const result = await createExportReview(file, {
        output,
        renderReport: values['render-report'],
        mapping: await read('source-mapping', exportSourceMappingSchema),
        loadVideo: definition
          ? async (report) => {
              const { audioMixEdit, musicSelection } = await readMixControls(
                values,
                signal,
              );
              const settings = report?.revisionEvidence?.settings;
              return loadVideo(definition, {
                params: await readParams(values.params, signal),
                processing: parseProcessingControls(values),
                signal,
                audioMixEdit,
                musicSelection,
                quality: settings?.quality,
                preview: settings?.burnSubtitles === false,
              });
            }
          : undefined,
        marks: await read('marks', exportReviewMarksSchema),
        signal,
      });
      console.log(
        json ? formatJson(result) : 'Open ' + join(result.output, 'index.html'),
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
    if (json) console.log(formatJson(result));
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
