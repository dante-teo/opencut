import { placeSequence } from '@opencut/sdk';
import { placeSequence as sourcePlacement } from '../../packages/core/src/video-sequence.js';
import { spawnSync } from 'node:child_process';
import { fileWorkers } from '../../scripts/test-workers.js';
import {
  globSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { matchesGlob, resolve } from 'node:path';
import { expect, it } from 'vitest';
import config from '../../vitest.config.js';
import { conformanceFiles } from '../../scripts/conformance-files.js';
import { runMedia } from '../../scripts/test-media-remainder.js';

it('loads the workspace SDK from source with no external tools on PATH', () => {
  expect(placeSequence).toBe(sourcePlacement);
  expect(process.env.PATH).toBe('');
});

it('selects each source test in exactly its intended mode', async () => {
  const files = globSync(['packages/**/*.test.ts', 'tests/**/*.test.ts'], {
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'tests/fixtures/generated/**',
    ],
  });
  for (const mode of ['test', 'e2e']) {
    if (typeof config !== 'function')
      throw new Error('Expected mode-aware config');
    const { test } = await config({ command: 'serve', mode });
    const selected = files.filter(
      (file) =>
        test?.include?.some((pattern) => matchesGlob(file, pattern)) &&
        !test.exclude?.some((pattern) => matchesGlob(file, pattern)),
    );
    expect(selected.length).toBeGreaterThan(0);
    expect(selected).toEqual(
      files.filter(
        (file) => file.endsWith('.e2e.test.ts') === (mode === 'e2e'),
      ),
    );
  }
});

it('runs the standalone media inventory exactly once across daily partitions', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  expect(scripts['test:media']).toBe(
    'pnpm build:packages && pnpm --filter @opencut/cli build && node --import tsx scripts/test-media-remainder.ts --all',
  );
  const daily = readFileSync('.github/workflows/release.yml', 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        !line.startsWith('#') &&
        /test:media|test:conformance|test-media-remainder|conformance\.ts|native\.spec/.test(
          line,
        ),
    );
  expect(daily).toEqual([
    'node --import tsx scripts/test-media-remainder.ts',
    'node --import tsx scripts/conformance.ts',
  ]);
  const all = globSync('tests/integration/*.native.spec.ts')
    .map((file) => resolve(file))
    .sort();
  for (const selection of ['all', 'remainder'] as const)
    expect(
      runMedia(selection, (command, args, options) => {
        expect(command).toBe(process.execPath);
        expect(options.stdio).toBe('inherit');
        expect(args.slice(0, 4)).toEqual([
          '--import',
          'tsx',
          '--test',
          `--test-concurrency=${fileWorkers('built')}`,
        ]);
        expect(
          [
            ...args.slice(4).map((file) => resolve(file)),
            ...(selection === 'remainder' ? conformanceFiles : []),
          ].sort(),
        ).toEqual(all);
        return { status: 7 };
      }),
    ).toBe(7);
  expect(runMedia('remainder', () => ({ status: 0 }))).toBe(0);
  expect(runMedia('remainder', () => ({ status: null }))).toBe(1);
  expect(() =>
    runMedia('remainder', () => ({
      status: null,
      error: new Error('spawn failed'),
    })),
  ).toThrow('spawn failed');
});

it.each([
  [1, 1, 1],
  [2, 1, 1],
  [3, 2, 2],
  [4, 3, 2],
  [16, 6, 2],
])('bounds file workers on %i CPUs', (cpus, source, built) => {
  expect(fileWorkers('source', cpus)).toBe(source);
  expect(fileWorkers('built', cpus)).toBe(built);
});

it.each([0, 1])(
  'propagates remainder CLI status %i',
  (status) => {
    // Stay under the checkout so both Node processes can resolve tsx with empty PATH.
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
