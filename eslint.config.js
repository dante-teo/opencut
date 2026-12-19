import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      'test-results/**',
      'conformance-results/**',
      'playwright-report/**',
      'coverage/**',
      'tests/fixtures/generated/**',
      'target/**',
    ],
  },
  js.configs.recommended,
  {
    files: [
      'scripts/benchmark-live-cache.mjs',
      'tests/creative-motion/engines.mjs',
    ],
    languageOptions: { globals: { window: 'readonly', document: 'readonly' } },
  },
  {
    files: ['scripts/test-retries.ts'],
    rules: {
      'no-empty-pattern': ['error', { allowObjectPatternsAsParameters: true }],
    },
  },
  {
    files: [
      'apps/cli/src/index.ts',
      'apps/preview-web/src/app.ts',
      'packages/graphics/src/diagnostics.ts',
      'packages/media/src/host-resources.ts',
      'packages/media/src/stem-assets.ts',
    ],
    rules: { 'no-empty': ['error', { allowEmptyCatch: true }] },
  },
  tseslint.configs.recommended,
  { files: ['**/*.js'], languageOptions: { sourceType: 'module' } },
  {
    files: ['packages/core/src/**/*.ts', 'packages/shared/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@opencut/cli',
                '@opencut/cli/**',
                '@opencut/graphics',
                '@opencut/graphics/**',
                'electron',
                'electron/**',
                'react',
                'react/**',
                'react-dom',
                'react-dom/**',
                '**/apps/**',
                '**/graphics/src/**',
              ],
              message:
                'Keep core and shared modules independent of application and graphics adapters.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/preview-web/src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                'fs',
                'fs/**',
                'child_process',
                '@opencut/*',
                '**/packages/**',
                '**/cli/src/**',
              ],
              allowTypeImports: true,
              message: 'Use the preview service for playback and review data.',
            },
          ],
        },
      ],
      'no-restricted-properties': [
        'error',
        ...[
          'showOpenFilePicker',
          'showSaveFilePicker',
          'showDirectoryPicker',
        ].map((property) => ({
          property,
          message: 'Project files are owned by the CLI.',
        })),
      ],
    },
  },
  {
    files: [
      'apps/preview-web/src/protocol.ts',
      'packages/core/src/render-storage.ts',
      'packages/media/src/playback-timing.ts',
      'packages/media/src/preview-layers.ts',
    ],
    rules: {
      'no-param-reassign': ['error', { props: true }],
      'no-restricted-globals': [
        'error',
        'document',
        'window',
        'process',
        'fetch',
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "ImportDeclaration[source.value=/^node:/][importKind!='type']",
          message:
            'Read platform state in the caller and pass it into the calculation.',
        },
      ],
    },
  },
  prettier,
);
