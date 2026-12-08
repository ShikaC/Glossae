import { defineConfig } from 'playwright/test'

export default defineConfig({
  testDir: '../tests/e2e',
  outputDir: '../test-results',
  timeout: 60_000,
  retries: 0,
  workers: 1,
  reporter: [['list'], ['html', { open: 'never', outputFolder: '../playwright-report' }]],
})
