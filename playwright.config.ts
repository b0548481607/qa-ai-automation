import { defineConfig, devices } from '@playwright/test';
import fs from 'fs';
import { currentEnv } from './config/environments';
import { deviceOptions } from './config/device';

const env = currentEnv();
const storageState = fs.existsSync(env.storageState) ? env.storageState : undefined;

export default defineConfig({
  testDir: './tests',
  // Long, for slow DEV environments.
  timeout: process.env.QA_TESTS_DIR ? 120_000 : 300_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: process.env.CI ? 2 : 3,
  // A project's suite runs against a site over the internet: one retry for a dropped connection.
  retries: process.env.CI || process.env.QA_TESTS_DIR ? 1 : 0,
  // Listing the tests (--list) only prints them: it must not overwrite the results of the last run.
  reporter: process.argv.includes('--list')
    ? [['list']]
    : [
        ['list'],
        ['html', { outputFolder: 'reports/html', open: 'never' }],
        ['json', { outputFile: 'reports/results.json' }],
      ],
  outputDir: 'reports/artifacts',
  use: {
    ...devices['Desktop Chrome'],
    // Installed Google Chrome (the corporate network blocks downloading Playwright's Chromium).
    // Set PW_CHANNEL=chromium to use Playwright's bundled browser instead.
    channel: process.env.PW_CHANNEL === 'chromium' ? undefined : process.env.PW_CHANNEL || 'chrome',
    // A computer screen, or a phone when the run asked for the mobile view (config/device.ts).
    ...deviceOptions(),
    locale: 'en-GB',
    storageState,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    // Video needs Playwright's ffmpeg, which the corporate antivirus blocks. Set PW_VIDEO=on to record.
    video: process.env.PW_VIDEO === 'on' ? 'retain-on-failure' : 'off',
    actionTimeout: 20_000,
    navigationTimeout: 60_000,
  },
  // A project of the run UI runs the tests of its own folder (QA_TESTS_DIR, e.g. tests/my-site).
  projects: process.env.QA_TESTS_DIR ? [{ name: process.env.QA_TESTS_DIR.split('/').pop() || 'tests', testDir: './' + process.env.QA_TESTS_DIR }] : [
    { name: 'site', testDir: './tests/site' },
    { name: 'dashboard', testDir: './tests/dashboard' },
    // Runs out of the box against a public practice site (no login, no settings).
    { name: 'demo', testDir: './tests/demo', use: { storageState: undefined } },
  ],
  metadata: { environment: env.label, site: env.siteUrl, dashboard: env.dashboardUrl },
});
