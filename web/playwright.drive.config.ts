import { defineConfig, devices } from "@playwright/test";

// The tests need the stack of e2e/scripts/up.sh (a real Drive). They are not part of the default suite.
export default defineConfig({
  testDir: "e2e-drive",
  globalSetup: "./e2e-drive/global-setup.ts",
  fullyParallel: true,
  workers: Number(process.env.DRIVE_WORKERS ?? 3),
  // A save to the host takes up to 30 s in production mode.
  timeout: 150_000,
  expect: { timeout: 15_000 },
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report-drive" }]],
  outputDir: "test-results-drive",
  use: { trace: "retain-on-failure", locale: "en-US" },
  // Two origins for the iframe test: 3001 is in the allowed list of the service, 3002 is not.
  webServer: [3001, 3002].map((port) => ({
    command: `node e2e-drive/host-page.mjs ${port}`,
    url: `http://localhost:${port}/healthz`,
    reuseExistingServer: true,
  })),
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
  ],
});
