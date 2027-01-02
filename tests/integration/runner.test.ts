import { placeSequence } from '@opencut/sdk';
import { placeSequence as sourcePlacement } from '../../packages/core/src/video-sequence.js';
import { fileWorkers } from '../../scripts/test-workers.js';
import { globSync, readFileSync } from 'node:fs';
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
  const files = globSync(
    ['apps/**/*.test.ts', 'packages/**/*.test.ts', 'tests/**/*.test.ts'],
    {
      exclude: [
        '**/node_modules/**',
        '**/dist/**',
        'tests/fixtures/generated/**',
      ],
    },
  );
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

it('runs the standalone media inventory exactly once in full acceptance', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  expect(scripts['test:media']).toBe(
    'pnpm build && node --import tsx scripts/test-media-remainder.ts --all',
  );
  const release = readFileSync('.github/workflows/release.yml', 'utf8');
  const acceptance = release
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        !line.startsWith('#') &&
        /test:media|test:conformance|test-media-remainder|conformance\.ts|native\.spec/.test(
          line,
        ),
    );
  expect(acceptance).toEqual([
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

it('keeps acceptance and benchmarks out of routine CI', () => {
  const linux = readFileSync('.github/workflows/linux.yml', 'utf8');
  const release = readFileSync('.github/workflows/release.yml', 'utf8');
  expect(release).not.toMatch(/^\s*schedule:/m);
  const manual = release.split(/^[ ]{6}- /m);
  const acceptance =
    /--mode e2e|pnpm (test:|fixtures:)|test-brew|test-media-remainder|conformance\.ts|playwright-core install/;
  expect(linux).not.toMatch(acceptance);
  expect(linux + release).not.toMatch(/scripts\/[^\s]*benchmark/);
  for (const step of manual.filter((step) => acceptance.test(step))) {
    expect(step).toMatch(/^\s*if: inputs\.full$/m);
  }
});
