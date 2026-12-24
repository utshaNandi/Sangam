import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist', 'Sangam-ayan-changes/**']),
  // Browser / React frontend configuration (strict browser globals, no Node globals leaked)
  {
    files: ['src/**/*.{js,jsx}', '*.jsx'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
  },
  // Express backend & Node.js scripts (Node globals only; no-undef remains fully enabled)
  {
    files: [
      'server.js',
      'api/**/*.js',
      'server/**/*.js',
      'scripts/**/*.{js,cjs,mjs}',
      'test_security_rules.mjs',
      'tests/**/*.mjs',
      'vite.config.js',
      'postcss.config.js',
      'tailwind.config.js',
      'eslint.config.js',
    ],
    extends: [js.configs.recommended],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
])
