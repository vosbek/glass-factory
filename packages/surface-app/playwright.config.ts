// The surface's end-to-end suite: Chromium against `gf surface serve --demo`, which each suite starts itself on a temp
// state directory and a free loopback port (e2e/server.ts). The scenarios share one room and run in order, so there is
// one worker. Locally, the HTML report and the traces of failed tests go under .glass/e2e (git-ignored). In CI there is
// no trace, video or HTML report, since they record the join links and session cookies of the run: CI keeps only the
// list output and the suite's own failure screenshots, which mask the invite link (surface.spec.ts), and scans them
// with `gf surface scan-artifacts` before it uploads them.
import { defineConfig } from '@playwright/test';

const ci = !!process.env.CI;

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  outputDir: '../../.glass/e2e/results',
  reporter: ci ? [['list']] : [['list'], ['html', { open: 'never', outputFolder: '../../.glass/e2e/report' }]],
  use: {
    browserName: 'chromium',
    viewport: { width: 1440, height: 900 },
    trace: ci ? 'off' : 'retain-on-failure',
    video: 'off',
    // The suite takes its own failure screenshots, with the invite link masked.
    screenshot: 'off',
  },
});
