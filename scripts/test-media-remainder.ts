import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import { conformanceFiles } from './conformance-files.js';

// The daily job follows this with conformance.ts. Keep the standalone
// test:media command exhaustive for callers running it by itself.
const files = globSync('tests/integration/*.native.spec.ts').filter(
  (file) => !conformanceFiles.includes(resolve(file)),
);
if (!files.length) throw new Error('No media tests discovered');
const result = spawnSync(
  process.execPath,
  ['--import', 'tsx', '--test', ...files],
  { stdio: 'inherit' },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
