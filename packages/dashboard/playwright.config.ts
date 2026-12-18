import { defineConfig, devices } from "@playwright/test";
import { DEFAULT_PROXY_PORT, MANAGEMENT_HOST } from "./e2e/global-setup";

/**
 * End-to-end: Chromium against a real ManyForge server (see e2e/global-setup.ts). `bun run e2e` builds the dashboard first, because the
 * server serves `packages/dashboard/dist`. The browser really browses `https://manage.forge.example/dashboard/`: the host (default
 * port) is mapped to the local TLS front the setup starts.
 */
const proxyPort = process.env.E2E_PROXY_PORT ?? String(DEFAULT_PROXY_PORT);

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  globalSetup: "./e2e/global-setup.ts",
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  retries: 0,
  reporter: [["list"]],
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: `https://${MANAGEMENT_HOST}`,
    ignoreHTTPSErrors: true, // the front's certificate is self-signed
    locale: "pt-BR",
    trace: "retain-on-failure",
    launchOptions: { args: [`--host-resolver-rules=MAP ${MANAGEMENT_HOST}:443 127.0.0.1:${proxyPort}`] },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  outputDir: "./e2e/.results",
});
