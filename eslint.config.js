// @ts-check
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  { ignores: ['dist/', 'coverage/', 'node_modules/'] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    rules: { '@typescript-eslint/no-extraneous-class': ['error', { allowWithDecorator: true }] },
    languageOptions: {
      globals: { AbortSignal: 'readonly' },
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            'eslint.config.js',
            'jest.config.js',
            'jest.integration.config.js',
            'jest.e2e.config.js',
            'infra/init-s3.mjs',
            'scripts/lint-openapi.mjs',
            'drizzle.config.ts',
          ],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
);
