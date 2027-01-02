import { fileWorkers } from './scripts/test-workers.js';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const packages = fileURLToPath(new URL('./packages/', import.meta.url));
const e2ePattern = '**/*.e2e.test.ts';

export default defineConfig(({ mode }) => {
  const e2e = mode === 'e2e';
  return {
    resolve: {
      alias: e2e
        ? []
        : [
            {
              find: /^@opencut\/([^/]+)$/,
              replacement: packages + '$1/src/index.ts',
            },
            {
              find: /^@opencut\/([^/]+)\/([^/]+)$/,
              replacement: packages + '$1/src/$2.ts',
            },
          ],
    },
    test: {
      environment: 'node',
      setupFiles: ['./scripts/test-retries.ts'],
      maxWorkers: fileWorkers(e2e ? 'built' : 'source'),
      env: e2e ? {} : { PATH: '' },
      exclude: [
        ...configDefaults.exclude,
        'tests/fixtures/generated/**',
        ...(e2e ? [] : [e2ePattern]),
      ],
      include: e2e
        ? [
            'apps/**/*.e2e.test.ts',
            'packages/**/*.e2e.test.ts',
            'tests/**/*.e2e.test.ts',
          ]
        : ['apps/**/*.test.ts', 'packages/**/*.test.ts', 'tests/**/*.test.ts'],
      testTimeout: e2e ? 30000 : 10000,
    },
  };
});
