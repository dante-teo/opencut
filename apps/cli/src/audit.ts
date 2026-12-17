import {
  auditDelivery,
  auditOptionsSchema,
  exportSourceMappingSchema,
} from '@opencut/core/video';
import { auditLines } from './audit-output.js';
import { type CommandOptions } from './commands.js';
import { frameIndices } from './frame-sampling.js';
import { withCommandCancellation } from './cancellation.js';
import { readParams, optionalJsonReader } from './json-argument.js';
import { loadVideo } from './video.js';
import { parseProcessingControls } from './recipe-options.js';
import { readMixControls } from './mix-options.js';
import { UsageError } from './usage.js';

export function runAudit(file: string, values: CommandOptions) {
  return withCommandCancellation(async (signal) => {
    const { definition, json } = values;
    if (!file.toLowerCase().endsWith('.mp4'))
      throw new UsageError('Choose an MP4 delivery.');
    if (!definition && (values['source-mapping'] || values.params))
      throw new UsageError(
        'Source mapping and parameters require --definition.',
      );
    const read = optionalJsonReader(values, signal);
    function invalidOption(error: unknown): never {
      throw new UsageError(String(error), { cause: error });
    }
    const checks = await read('audit-options', auditOptionsSchema).catch(
      invalidOption,
    );
    const mapping = await read(
      'source-mapping',
      exportSourceMappingSchema,
    ).catch(invalidOption);
    const params = await readParams(values.params, signal);
    const { audioMixEdit, musicSelection } = await readMixControls(
      values,
      signal,
    );
    const processing = parseProcessingControls(values);
    let last = 0,
      previous = '';
    const result = await auditDelivery(file, {
      signal,
      checks,
      mapping,
      report: values['render-report'],
      output: values.output,
      boundaries: frameIndices('boundaries', values.boundaries),
      ...(definition && {
        load: (settings) =>
          loadVideo(definition, {
            signal,
            params,
            audioMixEdit,
            musicSelection,
            processing,
            quality: settings?.quality,
            preview: settings?.burnSubtitles === false,
          }),
      }),
      progress(stage, count) {
        if (stage === previous && Date.now() - last < 1000) return;
        last = Date.now();
        previous = stage;
        process.stderr.write(
          (json
            ? JSON.stringify({ event: 'audit-progress', stage, count })
            : 'Auditing ' + stage + ' · ' + count) + '\n',
        );
      },
    }).catch((e) => {
      if (e instanceof RangeError) throw new UsageError(e.message);
      throw e;
    });
    const { status } = result;
    if (json) console.log(JSON.stringify(result));
    else {
      for (const line of auditLines(result)) console.log(line);
      if (checks?.layout || checks?.audioReview) {
        for (const finding of result.findings
          .filter((f) => f.classification && f.previewArgs)
          .slice(0, 16))
          console.log(
            `${finding.id} · ${finding.classification} · opencut argv: ${JSON.stringify(finding.previewArgs)}`,
          );
      }
    }
    if (status === 'fail' || (values.strict && status !== 'pass'))
      process.exitCode = 1;
  });
}
