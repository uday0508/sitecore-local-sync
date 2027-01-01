'use strict';

const js = require('@eslint/js');
const globals = require('globals');

const rules = {
  'no-unused-vars': [
    'error',
    { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true },
  ],
  'no-empty': ['error', { allowEmptyCatch: true }],
  'no-constant-condition': ['error', { checkLoops: false }],
  'prefer-const': ['error', { ignoreReadBeforeAssign: true }],
  'no-var': 'error',
  eqeqeq: ['error', 'always', { null: 'ignore' }],
  'no-shadow': 'off',
  'no-useless-escape': 'error',
  'no-control-regex': 'off',
};

module.exports = [
  { ignores: ['**/node_modules/**', '**/dist/**', '**/build/**', 'extension/*.vsix', 'docs/**'] },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: { ...globals.node } },
    rules,
  },
  {
    // The UI runs in a browser context (Electron renderer / VS Code webview).
    files: ['src/renderer/**/*.js', 'extension/webview/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, acquireVsCodeApi: 'readonly' } },
  },
];
