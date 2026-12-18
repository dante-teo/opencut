import { dirname, resolve } from 'node:path';
import { compareTimes } from '@opencut/core';
import { parseSubtitleTime } from '@opencut/core/video';
import type { DecodedAudioCheck } from '@opencut/media';
import { readJsonArgument } from './json-argument.js';
import { UsageError } from './usage.js';

function invalid(field: string, message: string): never {
  throw new UsageError('--audio-checks ' + field + ': ' + message);
}

const checkTypes = ['silence', 'level', 'match'] as const;
const rangeFields = {
  silence: ['start', 'end', 'peakDbfs'],
  level: ['start', 'end', 'minPeakDbfs', 'maxPeakDbfs'],
  match: [
    'start',
    'end',
    'reference',
    'sourceStart',
    'minimumCorrelation',
    'timingToleranceMs',
    'searchMs',
  ],
} satisfies Record<(typeof checkTypes)[number], readonly string[]>;

function object(value: unknown, field: string, keys: readonly string[]) {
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
  return parseAudioChecks(raw, dirname(path));
}

function parseAudioChecks(raw: unknown, directory: string) {
  if (
    raw &&
    typeof raw === 'object' &&
    ('audioReview' in raw ||
      'expectedSpeech' in raw ||
      'intentionalPauses' in raw)
  )
    invalid(
      'manifest',
      'Use review audit --audit-options with audioReview for speech warnings and intentional pauses. Export verification requires silence, level or match checks.',
    );
  const manifest = object(raw, 'manifest', checkTypes);
  const checks: DecodedAudioCheck[] = [];
  for (const type of checkTypes) {
    const entries = manifest[type];
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) invalid(type, 'Expected an array of ranges.');
    for (const [index, value] of entries.entries()) {
      if (checks.length >= 128)
        invalid('manifest', 'Split more than 128 ranges into separate runs.');
      const field = type + '[' + index + ']';
      const item = object(value, field, rangeFields[type]);
      const start = time(item.start, field + '.start');
      const end = time(item.end, field + '.end');
      if (compareTimes(start, end) >= 0)
        invalid(field + '.end', 'End must follow start.');
      const peak = (key: 'peakDbfs' | 'minPeakDbfs' | 'maxPeakDbfs') =>
        number(
          item[key],
          field + '.' + key,
          key === 'maxPeakDbfs' ? 0 : -60,
          -180,
          0,
        );
      if (type === 'silence') {
        const peakDbfs = peak('peakDbfs');
        checks.push({ type, start, end, peakDbfs });
        continue;
      }
      if (type === 'level') {
        const minPeakDbfs = peak('minPeakDbfs');
        const maxPeakDbfs = peak('maxPeakDbfs');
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
        reference: resolve(directory, item.reference),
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
