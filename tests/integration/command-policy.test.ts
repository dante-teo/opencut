import { expect, it } from 'vitest';
import {
  parseCommandLine,
  resolveCommand,
  usesPictureRevision,
} from '../../apps/cli/src/commands.js';

it.each([
  ['render', true, false],
  ['render --preflight', false, true],
  ['render --render-report-dir reports', true, true],
  ['render --audio-from approved.mp4', true, false],
  ['render plan', false, false],
  ['timeline inspect --metadata-only', false, false],
  ['inspect dependencies', false, false],
  ['build inspect', false, false],
] as const)(
  'selects cache retention and revision handling for %s',
  (args, retain, revision) => {
    const { values, positionals } = parseCommandLine([
      ...args.split(' '),
      'test.video.ts',
    ]);
    const { command, retainCache } = resolveCommand(positionals, values);
    expect(retainCache).toBe(retain);
    expect(usesPictureRevision(command, values)).toBe(revision);
  },
);
