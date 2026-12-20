import { windowCount } from './commands.js';
import {
  matchesFingerprint,
  transcriptSchema,
  transcriptDigest,
  parseSubtitleTime,
} from '@opencut/core/video';
import { fingerprintSourceFile, inspectMediaWindow } from '@opencut/media';
import { withCommandCancellation } from './cancellation.js';
import type { CommandOptions } from './commands.js';
import { readJsonArgument } from './json-argument.js';
import { positiveIntegerOption, UsageError } from './usage.js';

function seconds(value: string) {
  const time = parseSubtitleTime(value);
  return time.numerator / time.denominator;
}

export function runEditing(
  command: 'transcript digest' | 'media window',
  file: string,
  values: CommandOptions,
) {
  return withCommandCancellation(async (signal) => {
    if (command === 'media window') {
      if (
        !values.start ||
        !values.end ||
        (values.output !== undefined && !/\.png$/i.test(values.output))
      )
        throw new UsageError(
          'Provide --start and --end and optionally --output <new.png>.',
        );
      function threshold(
        key: 'min-mean-rgb' | 'min-rms-dbfs',
        low: number,
        high: number,
      ) {
        const raw = values[key];
        if (raw === undefined) return undefined;
        const n = Number(raw);
        if (!raw.trim() || !Number.isFinite(n) || n < low || n > high)
          throw new UsageError(
            '--' + key + ' must be between ' + low + ' and ' + high + '.',
          );
        return n;
      }
      const checks = [
        ['meanRgb', threshold('min-mean-rgb', 0, 255)],
        ['rmsDbfs', threshold('min-rms-dbfs', -180, 0)],
      ] as const;
      if (values.words && values.transcript === undefined)
        throw new UsageError('--words requires --transcript.');
      const start = seconds(values.start),
        end = seconds(values.end);
      let transcript, identity: string | undefined;
      if (values.transcript !== undefined) {
        const input = transcriptSchema.parse(
          await readJsonArgument('transcript', values.transcript, signal),
        );
        const actual = await fingerprintSourceFile(
          file,
          signal,
          'transcript verification',
          true,
        );
        identity = actual.identity;
        if (!matchesFingerprint(actual, input.source.fingerprint))
          throw new UsageError(
            '--transcript source fingerprint does not match media.',
          );
        transcript = transcriptDigest(input, {
          start,
          end,
          words: Boolean(values.words),
        });
      }
      const result = await inspectMediaWindow(
        file,
        start,
        end,
        positiveIntegerOption(values, 'count') ?? windowCount,
        values.output,
        signal,
        identity,
      );
      const issues = [];
      for (const bin of result.bins) {
        for (const [metric, minimum] of checks) {
          if (minimum === undefined) continue;
          const actual = bin[metric] ?? null;
          if (actual === null || actual < minimum)
            issues.push({ start: bin.start, metric, minimum, actual });
        }
      }
      if (issues.length) process.exitCode = 1;
      const status = issues.length
        ? 'review-required'
        : checks.some(([, minimum]) => minimum !== undefined)
          ? 'passed'
          : 'sampled';
      console.log(
        JSON.stringify(
          {
            ...result,
            transcript,
            ...(values.compact && {
              bins: undefined,
              count: result.bins.length,
            }),
            status,
            issues,
          },
          null,
          values.json ? 0 : 2,
        ),
      );
      return;
    }
    const takes = [];
    for (const path of [file, ...(values.candidate ?? [])]) {
      const rows = transcriptDigest(
        await readJsonArgument('transcript', path, signal),
        {
          ...(values.start !== undefined && { start: seconds(values.start) }),
          ...(values.end !== undefined && { end: seconds(values.end) }),
          ...(values.gap !== undefined && { gap: seconds(values.gap) }),
          ...(values.words && { words: true }),
        },
      );
      takes.push({ path, rows });
    }
    if (values.json) return console.log(JSON.stringify(takes));
    for (const { path, rows } of takes) {
      console.log(JSON.stringify(path));
      for (const row of rows) {
        const selection =
          'review' in row
            ? '! ' + JSON.stringify(row.review)
            : `${row.first}-${row.last}`;
        console.log(
          `${row.segment} ${selection} [${row.start}–${row.end}] ${JSON.stringify(row.text)}`,
        );
      }
    }
  });
}
