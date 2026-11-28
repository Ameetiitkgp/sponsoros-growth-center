import { defineConfig, devices } from "@playwright/test";

// E2E_BASE defaults to the live reviewer URL. Set E2E_BASE=http://127.0.0.1:4173 to test a local static copy.
const BASE = process.env.E2E_BASE || "https://ameetiitkgp.github.io/sponsoros-growth-center/";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 90_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"], ["json", { outputFile: "e2e-results.json" }], ["html", { open: "never" }]],
  use: { baseURL: BASE, trace: "retain-on-failure", screenshot: "only-on-failure", launchOptions: { executablePath: process.env.CHROME_PATH || undefined } },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 5"] }, grep: /@mobile/ },
  ],
});
