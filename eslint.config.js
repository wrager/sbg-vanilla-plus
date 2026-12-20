import eslint from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';
import eslintConfigPrettier from 'eslint-config-prettier';

const SKILL_SCRIPTS = ['.agents/skills/**/*.js'];

export default defineConfig(
  eslint.configs.recommended,
  {
    ignores: SKILL_SCRIPTS,
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
        onUnsupportedTypeScriptVersion: 'error',
      },
    },
    rules: {
      '@typescript-eslint/restrict-template-expressions': 'off',
    },
  },
  eslintConfigPrettier,
  {
    files: SKILL_SCRIPTS,
    languageOptions: {
      globals: {
        window: 'readonly',
        document: 'readonly',
        localStorage: 'readonly',
        sessionStorage: 'readonly',
        location: 'readonly',
        performance: 'readonly',
        console: 'readonly',
        URL: 'readonly',
      },
    },
  },
  {
    files: ['**/*.test.ts'],
    rules: {
      '@typescript-eslint/unbound-method': 'off',
    },
  },
  {
    ignores: [
      'dist/',
      'coverage/',
      'node_modules/',
      'refs/',
      'scripts/',
      '.claude/skills/',
      '.claude/worktrees/',
      'eslint.config.js',
      'jest.config.js',
    ],
  },
);
