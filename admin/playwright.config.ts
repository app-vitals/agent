/**
 * Playwright configuration for Admin UI E2E tests.
 * Runs headless Chromium against a local Bun.serve instance (port 3490).
 */

import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  timeout: 30_000,
  retries: 1,
  use: {
    baseURL: "http://localhost:3490",
    headless: true,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [
    {
      // Fake-data specs: each boots admin/e2e/test-server.ts (in-memory deps).
      name: "chromium",
      testIgnore: "**/*.real.e2e.ts",
      use: { browserName: "chromium" },
    },
    {
      // Real-service specs: real admin + chat on temporary Postgres databases
      // (ADMIN_E2E_PG_URL), seeded roles. See e2e/real/harness.ts.
      name: "real-services",
      testMatch: "**/*.real.e2e.ts",
      timeout: 60_000,
      retries: 0,
      // `context.request` calls carry neither Sec-Fetch-Site nor Origin, which
      // the console origin check (enforce by default) refuses; a real browser
      // always sends one. Send the header a same-origin browser would, so the
      // authz specs that expect 403 from the role checks are not satisfied by
      // the origin check instead.
      use: {
        browserName: "chromium",
        extraHTTPHeaders: { "Sec-Fetch-Site": "same-origin" },
      },
    },
  ],
});
