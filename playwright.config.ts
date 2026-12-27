import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

const CHROME_CANDIDATES = [
  process.env.PLAYWRIGHT_CHROME_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter((p): p is string => Boolean(p));
const systemChrome = CHROME_CANDIDATES.find((p) => existsSync(p));

export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  expect: {
    timeout: 12_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  use: {
    viewport: { width: 393, height: 852 },
    headless: true,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium',
        launchOptions: {
          ...(systemChrome ? { executablePath: systemChrome } : {}),
          args: ['--disable-lcd-text', '--font-render-hinting=full'],
        },
      },
    },
  ],
});
