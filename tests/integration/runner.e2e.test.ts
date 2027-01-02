import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it.each([0, 1])(
  'propagates remainder CLI status %i',
  (status) => {
    const cwd = mkdtempSync(resolve('.runner-'));
    try {
      const dir = resolve(cwd, 'tests/integration');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        resolve(dir, 'sample.native.spec.ts'),
        `console.log('ran sample'); process.exitCode = ${status};`,
      );
      writeFileSync(
        resolve(dir, 'video-definition.native.spec.ts'),
        `throw new Error('unexpected conformance');`,
      );
      const result = spawnSync(
        process.execPath,
        ['--import', 'tsx', resolve('scripts/test-media-remainder.ts')],
        { cwd, encoding: 'utf8', timeout: 15000 },
      );
      if (result.error) throw result.error;
      const output = result.stdout + result.stderr;
      expect(output).toContain('ran sample');
      expect(output).not.toContain('unexpected conformance');
      expect(result.status, output).toBe(status);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  20000,
);
