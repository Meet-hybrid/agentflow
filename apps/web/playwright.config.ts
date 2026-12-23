import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import { API_PORT, API_URL, STATE_FILE, WEB_ORIGIN } from "./e2e/support/test-env.ts";

process.env.E2E_STATE_FILE = STATE_FILE;

const apiDir = fileURLToPath(new URL("../api/", import.meta.url));
const webDir = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 20_000 },
  reporter: "list",
  use: {
    baseURL: WEB_ORIGIN,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    headless: true,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "node --env-file-if-exists=../../.env test/playwright-server.ts",
      cwd: apiDir,
      url: `${API_URL}/health`,
      timeout: 60_000,
      reuseExistingServer: false,
      env: {
        E2E_API_PORT: String(API_PORT),
        E2E_WEB_ORIGIN: WEB_ORIGIN,
        E2E_STATE_FILE: STATE_FILE,
        ...(process.env.AGENTFLOW_TEST_DATABASE_URL
          ? { AGENTFLOW_TEST_DATABASE_URL: process.env.AGENTFLOW_TEST_DATABASE_URL }
          : {}),
      },
    },
    {
      command: `pnpm exec vite --host ${new URL(WEB_ORIGIN).hostname} --port ${new URL(WEB_ORIGIN).port} --strictPort`,
      cwd: webDir,
      url: WEB_ORIGIN,
      timeout: 60_000,
      reuseExistingServer: false,
      env: { VITE_API_URL: API_URL },
    },
  ],
});
