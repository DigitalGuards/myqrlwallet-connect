import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import { fileURLToPath } from 'node:url';
import { doubleAssertionGuard, hardenedRules } from './scripts/eslint-policy.mjs';

const typedFiles = ['src/**/*.{ts,tsx,mts,cts}', 'test/**/*.{ts,tsx,mts,cts}', 'vitest.config.ts'];
// Match the complete file selection used by npm run lint.
export const strictFiles = ['src', 'test', 'scripts', '*.mjs', 'vitest.config.ts'];

export const baseConfig = [
  { ignores: ['dist/', 'node_modules/', 'example/'] },
  { linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' } },
  js.configs.recommended,
  ...[
    ...tsPlugin.configs['flat/strict-type-checked'],
    ...tsPlugin.configs['flat/stylistic-type-checked'],
    prettier,
  ].map((config) => ({ ...config, files: typedFiles })),
  {
    files: typedFiles,
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: {
        project: './tsconfig.eslint.json',
        tsconfigRootDir: fileURLToPath(new URL('.', import.meta.url)),
      },
    },
    rules: {
      ...hardenedRules,
      // Preserve the legacy unused-binding options, including caught errors.
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-restricted-syntax': ['error', doubleAssertionGuard],
    },
  },
  {
    files: ['src/**/*.{ts,tsx,mts,cts}', 'example/*.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['src/**/*.{ts,tsx,mts,cts}'],
    ignores: ['src/crypto/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@noble/*', '@theqrl/*'],
              message:
                'Crypto implementations may only be imported inside src/crypto/ (the primitive boundary).',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        doubleAssertionGuard,
        {
          selector: 'MemberExpression[property.name="subtle"]',
          message: 'WebCrypto SubtleCrypto may only be used inside src/crypto/.',
        },
        {
          selector: 'MemberExpression[property.name="getRandomValues"]',
          message: 'CSPRNG access may only happen inside src/crypto/ (randomBytes).',
        },
        {
          selector: 'MemberExpression[property.name="randomUUID"]',
          message:
            'Use randomUuid() from src/crypto/ so all randomness flows through the boundary.',
        },
        {
          selector: 'CallExpression[callee.object.name="Math"][callee.property.name="random"]',
          message: 'Math.random is forbidden in this SDK; use randomBytes() from src/crypto/.',
        },
      ],
    },
  },
  {
    files: [
      'test/**/*.{ts,tsx,mts,cts}',
      'src/**/__tests__/**/*.{ts,tsx,mts,cts}',
      'example/*.test.js',
    ],
    languageOptions: { globals: { ...globals.node, ...globals.vitest } },
  },
  {
    // These are compatibility tests for the deprecated verifier wrappers.
    files: ['src/signing/__tests__/parity.test.{ts,tsx,mts,cts}'],
    rules: {
      '@typescript-eslint/no-deprecated': [
        'error',
        {
          allow: [
            {
              from: 'file',
              name: ['verifyMessage', 'verifyTypedData'],
              path: 'src/signing/verify.ts',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['example/*.js', 'test-e2e.mjs', 'test-e2e-restore.mjs'],
    rules: { 'no-console': 'error' },
  },
  {
    files: ['*.mjs', 'scripts/**/*.mjs', 'vitest.config.ts', 'example/vite.config.js'],
    languageOptions: { globals: globals.node },
  },
  {
    // All SDK console output flows through this boundary.
    files: ['src/utils/logger.{ts,tsx,mts,cts}'],
    rules: { 'no-console': 'off' },
  },
  {
    // The test console filter: this setup file wraps console.warn and
    // console.error so the SDK's tagged output stays out of test logs.
    files: ['test/setup.{ts,tsx,mts,cts}'],
    rules: { 'no-console': 'off' },
  },
  {
    // Tests use this boundary to pass deliberately malformed values to typed APIs.
    files: ['test/helpers/malformed.{ts,tsx,mts,cts}'],
    rules: { '@typescript-eslint/consistent-type-assertions': 'off' },
  },
  {
    // The E2E harness runs in Node and reports progress and failures to the
    // terminal. Its console diagnostics are the command-line interface.
    files: ['test-e2e.mjs', 'test-e2e-restore.mjs'],
    rules: { 'no-console': 'off' },
  },
];

// Existing lint debt, including tests. Entries may only be removed.
// Regenerate with npm run lint:ratchet:update after fixing a file/rule pair.
// BEGIN LINT RATCHET
export const lintRatchet = [];
// END LINT RATCHET

export default [...baseConfig, ...lintRatchet];
