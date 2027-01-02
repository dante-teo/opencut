import { expect, it, vi } from 'vitest';
import {
  printHelp,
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
      'test.sequence.ts',
    ]);
    const { command, retainCache } = resolveCommand(positionals, values);
    expect(retainCache).toBe(retain);
    expect(usesPictureRevision(command, values)).toBe(revision);
  },
);

it('resolves scoped JSON help for every advertised command', () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    function catalog(args: string[]) {
      output.mockClear();
      printHelp(parseCommandLine(args).positionals.slice(1), true);
      expect(output).toHaveBeenCalledOnce();
      return JSON.parse(output.mock.calls[0]![0]).commands as {
        name: string;
      }[];
    }
    const commands = catalog(['help', '--json']);
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) {
      expect(
        catalog(['help', ...command.name.split(' '), '--json']),
      ).toContainEqual(command);
    }
  } finally {
    output.mockRestore();
  }
});
