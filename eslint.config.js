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
  prettier,
);
