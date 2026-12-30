import { formatJson } from './format-json.js';
import {
  inspectDeliveryRelocation,
  applyVideoCleanup,
  inspectVideoDependencies,
} from '@opencut/core/video';
import { withCommandCancellation } from './cancellation.js';
import { parseProcessingControls } from './recipe-options.js';
import { readParams } from './json-argument.js';
import type { CommandOptions } from './commands.js';
import { withDefinitionConsole } from './video.js';
import { UsageError } from './usage.js';

export function runDependencies(file: string, values: CommandOptions) {
  return withCommandCancellation(async (signal) => {
    const params = await readParams(values.params, signal);
    const output = values['relocated-output'];
    if (output !== undefined) {
      const report = values['render-report'];
      if (
        !output.trim() ||
        !report?.trim() ||
        Object.keys(values).some(
          (key) =>
            !['params', 'json', 'render-report', 'relocated-output'].includes(
              key,
            ),
        )
      )
        throw new UsageError(
          '--relocated-output requires a master path and --render-report. Only --params and --json may accompany this read-only diagnostic.',
        );
      const result = await withDefinitionConsole(() =>
        inspectDeliveryRelocation(file, report, output, { params, signal }),
      );
      console.log(formatJson(result));
      return;
    }
    const { cacheDirectory: recipeCache } = parseProcessingControls(values);
    const planId = values['apply-cleanup'];
    if (
      values['audio-from'] !== undefined &&
      (!values['audio-from'].trim() || !values['render-report'])
    )
      throw new UsageError(
        '--audio-from requires a replacement path and --render-report.',
      );
    if (
      values.closeout &&
      (!values['render-report'] || (!values['cleanup-plan'] && !planId))
    )
      throw new UsageError(
        '--closeout requires --render-report and --cleanup-plan or --apply-cleanup.',
      );
    if (values['dry-run'] && planId === undefined)
      throw new UsageError('--dry-run requires --apply-cleanup.');
    if (
      planId !== undefined &&
      (values['cleanup-plan'] || !/^[a-f0-9]{64}$/.test(planId))
    )
      throw new UsageError(
        '--apply-cleanup requires a reviewed cleanup plan ID from --cleanup-plan.',
      );
    const options = {
      signal,
      params,
      recipeCache,
      artifactRoots: values['artifact-root'],
      renderReport: values['render-report'],
      audioFrom: values['audio-from'],
      closeout: values.closeout,
    };
    if (planId !== undefined) {
      const result = await withDefinitionConsole(() =>
        applyVideoCleanup(file, {
          ...options,
          planId,
          dryRun: values['dry-run'],
        }),
      );
      console.log(formatJson(result));
      if (result.status !== 'applied' && result.status !== 'dry-run')
        process.exitCode = 1;
      return;
    }
    const result = await withDefinitionConsole(() =>
      inspectVideoDependencies(file, {
        ...options,
        cleanupPlan: values['cleanup-plan'],
      }),
    );
    console.log(formatJson(result));
  });
}
