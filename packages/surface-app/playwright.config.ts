// The surface's end-to-end suite: Chromium against `gf surface serve --demo`, which each suite starts itself on a temp
// state directory and a free loopback port (e2e/server.ts). The scenarios share one room and run in order, so there is
// one worker. Reports and failure traces go under .glass/e2e (git-ignored); CI uploads them when a run fails.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  outputDir: '../../.glass/e2e/results',
  reporter: [['list'], ['html', { open: 'never', outputFolder: '../../.glass/e2e/report' }]],
  use: {
    browserName: 'chromium',
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
