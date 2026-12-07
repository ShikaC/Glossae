import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const repoRoot = resolve(import.meta.dirname, '..')

export default defineConfig({
  root: repoRoot,
  resolve: {
    alias: {
      '@core': resolve(repoRoot, 'src/core'),
      '@contracts': resolve(repoRoot, 'src/contracts'),
      '@main': resolve(repoRoot, 'src/main'),
      '@renderer': resolve(repoRoot, 'src/renderer'),
    },
  },
  test: {
    include: ['tests/{unit,contract,integration}/**/*.test.{ts,tsx}'],
    environment: 'node',
    passWithNoTests: true,
  },
})
