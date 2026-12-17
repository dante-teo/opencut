import { fileWorkers } from './test-workers.js';
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import { conformanceFiles } from './conformance-files.js';

// The daily job follows this with conformance.ts. Keep the standalone
// test:media command exhaustive for callers running it by itself.
export function runMedia(
  selection: 'all' | 'remainder',
  spawn: (
    command: string,
    args: string[],
    options: { stdio: 'inherit' },
  ) => { error?: Error; status: number | null } = spawnSync,
) {
  const files = globSync('tests/integration/*.native.spec.ts').filter(
    (file) => selection === 'all' || !conformanceFiles.includes(resolve(file)),
  );
  if (!files.length) throw new Error('No media tests discovered');
  const result = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--test',
      `--test-concurrency=${fileWorkers('built')}`,
      ...files.sort(),
    ],
    { stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (import.meta.main)
  process.exitCode = runMedia(
    process.argv[2] === '--all' ? 'all' : 'remainder',
  );
