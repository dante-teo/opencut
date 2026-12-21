import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { stemWorker } from './stem-worker.js';
import { separationCatalog } from './separation.js';

it('runs the Python waveform adapter with simultaneous hard-panned speakers and reordered instruments', () => {
  const python = [
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
  ].find(existsSync);
  const exporter = fileURLToPath(
    new URL('../../../scripts/export-separator.py', import.meta.url),
  );
  const roles = separationCatalog.find(
    (item) => item.id === 'deformer-s',
  )!.roles;
  const result = execFileSync(
    python ?? 'python3',
    [
      '-I',
      '-B',
      fileURLToPath(
        new URL('../../../scripts/test-separator.py', import.meta.url),
      ),
      exporter,
      ...roles,
    ],
    { input: stemWorker, encoding: 'utf8', timeout: 5000 },
  );
  expect(result.trim()).toBe('cpu');
});
