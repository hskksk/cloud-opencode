import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './test/e2e',
  workers: 1,
  timeout: 75_000,
  use: {
    baseURL: 'http://127.0.0.1:3100',
    launchOptions: { executablePath: process.env.CONSOLE_CHROMIUM_EXECUTABLE },
  },
  webServer: {
    command: 'pnpm exec tsx test/e2e/start.ts',
    url: 'http://127.0.0.1:3100/login',
    timeout: 45_000,
    reuseExistingServer: false,
  },
});
