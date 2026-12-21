import { readMixControls } from './mix-options.js';
import { runAudioOperation } from '@opencut/core/video';
import { withCommandCancellation } from './cancellation.js';
import { readJsonArgument } from './json-argument.js';
import type { CommandOptions } from './commands.js';

export async function readAudioJson(
  flag: string,
  value: string | undefined,
  signal: AbortSignal,
): Promise<unknown> {
  if (value === undefined) return undefined;
  if (value.trimStart().startsWith('{') || value.trimStart().startsWith('[')) {
    signal.throwIfAborted();
    if (Buffer.byteLength(value, 'utf8') > 1048576)
      throw new Error(`--${flag} exceeds the 1 MiB JSON limit.`);
    return JSON.parse(value) as unknown;
  }
  return readJsonArgument(flag, value, signal, 1048576);
}
export async function runAudioCommand(
  operation: string,
  file: string,
  values: CommandOptions,
) {
  await withCommandCancellation(async (signal) => {
    let audioMixEdit;
    let request: unknown;
    let params: unknown;
    let factoryCandidate: NonNullable<
      Parameters<typeof runAudioOperation>[1]
    >['factoryCandidate'];
    try {
      if (operation === 'verify' || operation === 'capabilities') {
        const supplied = process.env.OPENCUT_FACTORY_CANDIDATE;
        if (supplied !== undefined) {
          if (Buffer.byteLength(supplied, 'utf8') > 1048576)
            throw new Error('Factory identity exceeds the 1 MiB JSON limit.');
          factoryCandidate = JSON.parse(supplied);
        }
      }
      if (values['mix-settings'] !== undefined)
        audioMixEdit = (await readMixControls(values, signal)).audioMixEdit;
      request = await readAudioJson('request', values.request, signal);
      params = await readAudioJson('params', values.params, signal);
    } catch (error) {
      process.exitCode = 1;
      console.log(
        JSON.stringify({
          version: 1,
          operation,
          status: signal.aborted ? 'incomplete' : 'error',
          revisionId: null,
          scope: null,
          sources: [],
          stages: [],
          backends: [],
          measurements: [],
          warnings: [],
          outputs: [],
          usage: { elapsedMs: 0, hashedBytes: 0 },
          diagnostics: [
            {
              code: signal.aborted ? 'CANCELLED' : 'INVALID_REQUEST',
              path: 'arguments',
              message: error instanceof Error ? error.message : String(error),
            },
          ],
        }),
      );
      return;
    }
    const result = await runAudioOperation(operation, {
      definition: file || undefined,
      params,
      request,
      output: values.output,
      audioMixEdit,
      signal,
      factoryCandidate,
      onProgress: values.progress
        ? (fraction) => console.error(JSON.stringify({ operation, fraction }))
        : undefined,
    });
    if (result.status !== 'complete') process.exitCode = 1;
    console.log(JSON.stringify(result));
  });
}
