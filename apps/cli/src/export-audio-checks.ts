import { dirname, resolve } from 'node:path';
import { compareTimes } from '@opencut/core';
import { parseSubtitleTime } from '@opencut/core/video';
import type { DecodedAudioCheck } from '@opencut/media';
import { readJsonArgument } from './json-argument.js';
import { UsageError } from './usage.js';

function invalid(field: string, message: string): never {
  throw new UsageError('--audio-checks ' + field + ': ' + message);
}

function object(value: unknown, field: string, keys: string[]) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    invalid(field, 'Expected an object.');
  const item = value as Record<string, unknown>;
  for (const key of Object.keys(item))
    if (!keys.includes(key)) invalid(field + '.' + key, 'Unknown field.');
  return item;
}

function time(value: unknown, field: string) {
  const input =
    typeof value === 'number' && Number.isFinite(value)
      ? value > 0 && value < 1e-6
        ? value.toFixed(9)
        : String(value)
      : typeof value === 'string'
        ? value.trim()
        : '';
  try {
    return parseSubtitleTime(
      /^\d+:\d{2}(?::\d{2})?$/.test(input) ? input + '.0' : input,
    );
  } catch {
    return invalid(
      field,
      'Enter non-negative seconds, a fraction, or a clock time.',
    );
  }
}

function number(
  value: unknown,
  field: string,
  fallback: number,
  min: number,
  max: number,
) {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < min ||
    value > max
  )
    invalid(field, 'Enter a number from ' + min + ' to ' + max + '.');
  return value;
}

export async function readAudioChecks(path: string, signal: AbortSignal) {
  const raw = await readJsonArgument('audio-checks', path, signal, 1024 * 1024);
  const manifest = object(raw, 'manifest', ['silence', 'level', 'match']);
  const checks: DecodedAudioCheck[] = [];
  for (const type of ['silence', 'level', 'match'] as const) {
    const entries = manifest[type];
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) invalid(type, 'Expected an array of ranges.');
    for (const [index, value] of entries.entries()) {
      if (checks.length >= 128)
        invalid('manifest', 'Split more than 128 ranges into separate runs.');
      const field = type + '[' + index + ']';
      const item = object(value, field, [
        'start',
        'end',
        ...(type === 'silence'
          ? ['peakDbfs']
          : type === 'level'
            ? ['minPeakDbfs', 'maxPeakDbfs']
            : [
                'reference',
                'sourceStart',
                'minimumCorrelation',
                'timingToleranceMs',
                'searchMs',
              ]),
      ]);
      const start = time(item.start, field + '.start');
      const end = time(item.end, field + '.end');
      if (compareTimes(start, end) >= 0)
        invalid(field + '.end', 'End must follow start.');
      if (type === 'silence') {
        const peakDbfs = number(
          item.peakDbfs,
          field + '.peakDbfs',
          -60,
          -180,
          0,
        );
        checks.push({ type, start, end, peakDbfs });
        continue;
      }
      if (type === 'level') {
        const minPeakDbfs = number(
          item.minPeakDbfs,
          field + '.minPeakDbfs',
          -60,
          -180,
          0,
        );
        const maxPeakDbfs = number(
          item.maxPeakDbfs,
          field + '.maxPeakDbfs',
          0,
          -180,
          0,
        );
        if (minPeakDbfs >= maxPeakDbfs)
          invalid(field, 'Minimum must be below maximum.');
        checks.push({ type, start, end, minPeakDbfs, maxPeakDbfs });
        continue;
      }
      if (typeof item.reference !== 'string' || !item.reference.trim())
        invalid(field + '.reference', 'Choose a local media file.');
      const timingToleranceMs = number(
        item.timingToleranceMs,
        field + '.timingToleranceMs',
        1,
        0,
        250,
      );
      const searchMs = number(item.searchMs, field + '.searchMs', 50, 0, 250);
      if (timingToleranceMs > searchMs)
        invalid(
          field + '.timingToleranceMs',
          'Timing tolerance must be within the search window.',
        );
      checks.push({
        type,
        start,
        end,
        reference: resolve(dirname(path), item.reference),
        sourceStart: time(
          item.sourceStart === undefined ? 0 : item.sourceStart,
          field + '.sourceStart',
        ),
        minimumCorrelation: number(
          item.minimumCorrelation,
          field + '.minimumCorrelation',
          0.85,
          0.01,
          1,
        ),
        timingToleranceMs,
        searchMs,
      });
    }
  }
  if (!checks.length)
    invalid('manifest', 'Declare at least one silence, level or match range.');
  return checks;
}
