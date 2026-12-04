import { defineConfig, devices } from '@playwright/test';

// The dev server by default; E2E_BASE_URL=http://localhost:4173 npx playwright test runs against
// `npm run preview` (the built site) instead.
const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';

export default defineConfig({
  testDir: 'e2e',
  timeout: 120_000,
  expect: { timeout: 60_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: { baseURL, ...devices['Desktop Chrome'] },
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : { command: 'npm run dev', url: baseURL, reuseExistingServer: true, timeout: 120_000 },
});
