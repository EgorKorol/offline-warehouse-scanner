import { defineConfig, devices } from '@playwright/test';

const isCI = Boolean(process.env['CI']);

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  reporter: isCI ? 'github' : 'list',
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      command: 'pnpm --filter @warehouse/api run start',
      cwd: '..',
      url: 'http://localhost:3001/api/health',
      reuseExistingServer: !isCI,
      timeout: 30_000,
    },
    {
      command: 'pnpm --filter @warehouse/web run dev',
      cwd: '..',
      url: 'http://localhost:5173',
      reuseExistingServer: !isCI,
      timeout: 30_000,
    },
  ],
});
