import { randomBytes } from "node:crypto";

import { defineConfig, devices } from "@playwright/test";

import { e2eSentryDsn } from "./test/sentry-sink";

// Set by scripts/e2e.ts (`bun e2e`), which creates the run's database and storage
// directory around the run.
const port = process.env.E2E_PORT;
const databaseUrl = process.env.E2E_DATABASE_URL;
const storageDir = process.env.E2E_STORAGE_DIR;
const sentryPort = process.env.E2E_SENTRY_PORT;
if (!port || !databaseUrl || !storageDir || !sentryPort) {
  throw new Error("Run the E2E tests with `bun e2e`: it creates their database first.");
}
const baseURL = `http://localhost:${port}`;

// The production server, built for every run (so it never tests a stale build): the build
// inlines the browser's DSN, which points at this run's envelope sink.
const command = `bun run build && bun run start -p ${port}`;

export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.e2e.ts",
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI
    ? [["github"], ["html", { open: "never" }]]
    : [["list"], ["html", { open: "never" }]],
  use: {
    baseURL,
    trace: "on-first-retry",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command,
    // Up means the database answers too (503 until then).
    url: `${baseURL}/api/health`,
    // Never another server: it would run on another database than this run's. The port
    // is a free one anyway.
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: "pipe",
    // Everything the app reads (src/lib/env.ts), so .env.local, which Next and Bun load
    // too, can't change the run: a variable set here wins over the files, even empty.
    env: {
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: baseURL,
      // The chat route calls the chat model in the app itself (the worker has its own
      // mock, scripts/e2e.ts): mock models, and no key from .env.local.
      AI_MOCK: "1",
      GEMINI_API_KEY: "",
      // Never called: the test signs in as a guest.
      GITHUB_CLIENT_ID: "e2e",
      GITHUB_CLIENT_SECRET: "e2e",
      // Every test signs in a new guest from the same address.
      GUEST_SIGNINS_PER_HOUR: "1000",
      // A test adds sources and asks in quick succession, faster than a person would; the
      // per-minute limit has its own tests (src/lib/usage).
      GUEST_REQUESTS_PER_MINUTE: "1000",
      // The mock web search proposes the E2E site's pages (scripts/e2e.ts).
      E2E_SITE_PORT: process.env.E2E_SITE_PORT ?? "",
      // The run's envelope sink (test/sentry-sink.ts), for the server and, inlined by the
      // build, the browser: the server forwards only envelopes for its own DSN.
      SENTRY_DSN: e2eSentryDsn(sentryPort),
      NEXT_PUBLIC_SENTRY_DSN: e2eSentryDsn(sentryPort),
      APP_COMMIT: "e2ec0de",
      NEXT_PUBLIC_APP_COMMIT: "e2ec0de",
    },
  },
});
