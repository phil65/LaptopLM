// One database per `bun test` run: created and migrated here, before any test file loads,
// and dropped when the run ends. Tests share it and keep their data apart with random IDs.
import { afterAll } from "bun:test";

import { AsyncLocalStorage } from "node:async_hooks";

import { closeDb } from "@/lib/db";
import { createDatabase, databaseUrl, dropDatabase } from "@/lib/db/admin";
import { runMigrations } from "@/lib/db/migrate";

// Next.js puts AsyncLocalStorage on globalThis before it loads its server modules
// (node-environment-baseline.js); some of them (reached through next/navigation and
// next/headers) patch console and how errors are inspected to use it, and without it the
// first error a later test formats (a test name's %p) throws between tests. Only tests
// get it: the worker runs under plain Bun without it, so the code it loads may not import
// next/* (the worker override in .oxlintrc.json).
const scope = globalThis as { AsyncLocalStorage?: typeof AsyncLocalStorage };
scope.AsyncLocalStorage ??= AsyncLocalStorage;

// One run makes thousands of model calls and requests, a few users many of them: the
// other features' tests mustn't trip the daily budget, a user's share of it or the
// per-minute rate limits (src/lib/usage). Their own tests pass their own values. Before
// anything reads the quotas' settings (cached on first use).
process.env.DAILY_BUDGET_USD = "1000000";
process.env.GUEST_DAILY_SPEND_USD = "1000000";
process.env.GUESTS_DAILY_BUDGET_USD = "1000000";
process.env.USER_DAILY_SPEND_USD = "1000000";
process.env.GUEST_REQUESTS_PER_MINUTE = "1000000";
process.env.USER_REQUESTS_PER_MINUTE = "1000000";

// The server to create the database on: DATABASE_URL's (CI's service), else compose.dev.yml's.
const serverUrl =
  process.env.DATABASE_URL || "postgres://postgres:dev@127.0.0.1:5433/laptoplm";
const name = `laptoplm_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

async function cleanUp(): Promise<void> {
  await closeDb();
  await dropDatabase(serverUrl, name);
}

try {
  await createDatabase(serverUrl, name);
} catch (error) {
  let host = "DATABASE_URL";
  try {
    host = new URL(serverUrl).host;
  } catch {
    // An unparseable URL: the original error says so.
  }
  throw new Error(
    `bun test needs Postgres at ${host} (docker compose -f compose.dev.yml up -d)`,
    {
      cause: error,
    },
  );
}

// Before anything calls dbEnv(): it reads the variable once and caches it.
process.env.DATABASE_URL = databaseUrl(serverUrl, name);

try {
  await runMigrations();
} catch (error) {
  // The migration error is the one to see, not a failing cleanup's.
  await cleanUp().catch((cleanupError: unknown) => {
    console.error(`Could not drop ${name}:`, cleanupError);
  });
  throw error;
}

// Bun awaits this after the last file. Not when every file of the run failed to load: then
// it exits before the drop finishes and the database stays (like a Ctrl-C'd run).
afterAll(cleanUp);
