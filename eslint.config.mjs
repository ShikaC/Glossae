import js from '@eslint/js'
import eslintConfigPrettier from 'eslint-config-prettier'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

const nodeBuiltins = [
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'out/**',
      'release/**',
      'coverage/**',
      'node_modules/**',
      'playwright-report/**',
      'test-results/**',
      '.local/**',
      '.omo/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['scripts/**/*.{mjs,cjs,js}'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        Buffer: 'readonly',
      },
    },
  },
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
    },
  },
  // 架构边界：core 只允许使用标准 JavaScript/TypeScript 能力
  {
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'electron', message: 'src/core 严禁依赖 Electron。' },
            ...nodeBuiltins.map((mod) => ({
              name: mod,
              message: `src/core 严禁依赖 Node 内置模块 (${mod})。`,
            })),
          ],
          patterns: [
            { group: ['node:*'], message: 'src/core 严禁依赖 Node 内置模块。' },
            { group: ['zod', 'zod/*'], message: 'src/core 严禁引入第三方运行时包 (zod)。' },
            {
              group: ['react', 'react/*', 'react-dom', 'zustand', 'zustand/*'],
              message: 'src/core 严禁引入 UI 或状态库。',
            },
            {
              group: [
                '@radix-ui/*',
                'better-sqlite3',
                'selection-hook',
                'active-win',
                '@gutenye/*',
                'linkedom',
                '@mozilla/*',
                'yaml',
                '@electron-toolkit/*',
              ],
              message: 'src/core 严禁引入第三方平台或运行时依赖。',
            },
            {
              group: [
                '@contracts/*',
                '@main/*',
                '@renderer/*',
                '**/contracts/**',
                '**/main/**',
                '**/preload/**',
                '**/renderer/**',
              ],
              message: 'src/core 仅允许依赖 src/core 内部模块。',
            },
          ],
        },
      ],
    },
  },
  // 架构边界：contracts 只能依赖 core 类型与 zod
  {
    files: ['src/contracts/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: 'electron', message: 'src/contracts 严禁依赖 Electron。' }],
          patterns: [
            { group: ['node:*'], message: 'src/contracts 严禁依赖 Node 内置模块。' },
            {
              group: ['@main/*', '@renderer/*', '**/main/**', '**/preload/**', '**/renderer/**'],
              message: 'src/contracts 严禁反向依赖 main/preload/renderer。',
            },
          ],
        },
      ],
    },
  },
  // 架构边界：renderer 与 preload 严禁直接导入 src/core，须通过 contracts 消费
  {
    files: ['src/renderer/**/*.{ts,tsx}', 'src/preload/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@core/*', '**/core/**', '../core/**', '../../core/**', '../../../core/**'],
              message: 'renderer 与 preload 严禁直接导入 src/core，请通过 src/contracts 引入。',
            },
            {
              group: ['@main/*', '**/main/**'],
              message: 'renderer 与 preload 严禁导入 src/main。',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: 'electron', message: 'renderer 启用 sandbox，严禁直接导入 electron。' }],
          patterns: [
            { group: ['node:*'], message: 'renderer 启用 sandbox，严禁直接导入 Node 内置模块。' },
            {
              group: ['@core/*', '**/core/**', '../core/**', '../../core/**', '../../../core/**'],
              message: 'renderer 严禁直接导入 src/core，请通过 src/contracts 引入。',
            },
            { group: ['@main/*', '**/main/**'], message: 'renderer 严禁导入 src/main。' },
          ],
        },
      ],
    },
  },
  eslintConfigPrettier,
)
