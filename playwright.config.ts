import { defineConfig, devices } from '@playwright/test';

const PORT = 4178;

/** Runs against the built app, because only a build has the service worker's list of files. */
export default defineConfig({
  testDir: 'e2e',
  timeout: 180_000,
  expect: { timeout: 30_000 },
  forbidOnly: !!process.env.CI,
  fullyParallel: false,
  workers: 2,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}/mountaineering/`,
    trace: 'off',
    channel: process.env.SHELL_ONLY ? undefined : 'chromium',
  },
  projects: [
    { name: 'phone', use: { ...devices['iPhone 13'], browserName: 'chromium', deviceScaleFactor: 1 } },
    { name: 'desktop', use: { browserName: 'chromium', viewport: { width: 1280, height: 800 } } },
  ],
  webServer: {
    command: `npx vite preview --port ${PORT} --strictPort`,
    env: { VITE_BASE_PATH: '/mountaineering/' },
    url: `http://localhost:${PORT}/mountaineering/`,
    reuseExistingServer: false,
  },
});
