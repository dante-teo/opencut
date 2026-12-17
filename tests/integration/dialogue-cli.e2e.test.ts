import { cliEntry as entry } from './cli-entry.js';
import { observeChild } from './lifecycle.js';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fixtureDirectory } from '../fixture-paths.js';

const audioProbe = {
  format: { format_name: 'wav', duration: '1' },
  streams: [{ index: 0, codec_type: 'audio', codec_name: 'pcm_s16le' }],
};

describe.skipIf(process.platform === 'win32')('dialogue CLI preflight', () => {
  let directory: string;

  beforeEach(() => {
    mkdirSync(fixtureDirectory, { recursive: true });
    directory = mkdtempSync(join(fixtureDirectory, 'dialogue-cli-'));
    writeFileSync(join(directory, 'source.wav'), '');
    writeFileSync(
      join(directory, 'ffprobe'),
      `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(audioProbe)}'\n`,
      { mode: 0o755 },
    );
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  async function runDialogue(
    python: string,
    interrupt?: { probe: string; signal: NodeJS.Signals },
  ) {
    const child = spawn(
      process.execPath,
      [entry, 'separate-dialogue', 'source.wav', '-o', 'stems', '--json'],
      {
        cwd: directory,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
          ...process.env,
          HOME: directory,
          PATH: [directory, dirname(process.execPath)].join(delimiter),
          OPENCUT_DIALOGUE_PYTHON: python,
          NODE_NO_WARNINGS: '1',
        },
      },
    );
    const observer = observeChild(child);
    try {
      if (interrupt) {
        await observer.marker(
          join(directory, interrupt.probe + '.ready'),
          10_000,
        );
        expect(child.kill(interrupt.signal)).toBe(true);
      }
      const [status, signal] = await observer.closed(10_000);
      expect(signal, observer.stderr).toBeNull();
      return { status, stderr: observer.stderr };
    } finally {
      await observer.dispose();
    }
  }

  it('reports a missing Python backend as a missing dependency', async () => {
    const result = await runDialogue(join(directory, 'absent-python'));
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      error: {
        code: 'MISSING_DEPENDENCY',
        message: expect.stringContaining('opencut models inspect'),
      },
    });
  });

  it.each([
    { probe: 'version', signal: 'SIGINT', exitCode: 130 },
    { probe: 'runtime', signal: 'SIGTERM', exitCode: 143 },
  ] as const)(
    'cancels while the Python $probe probe is running',
    async ({ probe, signal, exitCode }) => {
      const python = join(directory, 'python');
      writeFileSync(
        python,
        `#!/usr/bin/env node
const probingVersion = process.argv.at(-1).includes('version("eluate")');
if (${probe === 'runtime'} && probingVersion) {
  console.log('0.0.3');
} else {
  // Hold the probe until cancellation; EOF also releases it if the CLI dies.
  process.stdin.resume();
  process.getBuiltinModule('node:fs').writeFileSync(probingVersion ? 'version.ready' : 'runtime.ready', '');
}
`,
        { mode: 0o755 },
      );
      const result = await runDialogue(python, { probe, signal });
      expect(result.status, result.stderr).toBe(exitCode);
      expect(JSON.parse(result.stderr)).toMatchObject({
        ok: false,
        error: { message: 'Render cancelled.' },
      });
    },
  );
});
