import {
  auditDelivery,
  auditOptionsSchema,
  exportSourceMappingSchema,
} from '@opencut/core/video';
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
    const { media, coverage, summary, status } = result;
    if (json) console.log(JSON.stringify(result));
    else {
      console.log('OpenCut delivery audit · ' + status);
      console.log(
        `${media.video?.width} × ${media.video?.height} · ${media.video?.frameRate} fps · ${media.durationSeconds.toFixed(3)}s · ${coverage.decodedFrames} frames`,
      );
      console.log(
        `${coverage.verifiedCues}/${coverage.audioCues} cues verified · ${coverage.segmentBoundaries} seams · ${summary.warning} warnings · ${summary.fail} failures · ${summary.inconclusive} inconclusive · ${summary.skipped} skipped`,
      );
      for (const f of result.findings
        .filter((f) => f.status !== 'pass')
        .sort(
          (a, b) => Number(b.status === 'fail') - Number(a.status === 'fail'),
        )
        .slice(0, 16))
        console.log(`${f.timestamp.toFixed(3)}s · ${f.id} · ${f.reason}`);
    }
    if (status === 'fail' || (values.strict && status !== 'pass'))
      process.exitCode = 1;
  });
}
