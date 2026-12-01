import "server-only";

import { SQL } from "bun";
import { drizzle, type BunSQLDatabase } from "drizzle-orm/bun-sql";

import { dbEnv } from "@/lib/env";

import * as schema from "./schema";

export { schema };

export type Db = BunSQLDatabase<typeof schema> & { $client: SQL };

// A client for exactly the database the URL names. Bun lets PGDATABASE override a URL's
// database (the other PG* variables lose to the URL), so the name goes in as an option,
// which beats both.
export function createClient(url: string, options: { max?: number } = {}): SQL {
  const database = decodeURIComponent(new URL(url).pathname.slice(1));
  return new SQL({ url, ...options, ...(database ? { database } : {}) });
}

// On globalThis: `next dev` re-evaluates modules on every change, and a module-level
// cache would open a new pool each time.
const cache = globalThis as typeof globalThis & { laptoplmDb?: Db };

// Created on first use, so importing this module needs no DATABASE_URL (builds, unit tests).
export function getDb(): Db {
  cache.laptoplmDb ??= drizzle({ client: createClient(dbEnv().DATABASE_URL), schema });
  return cache.laptoplmDb;
}

// Ends the pool: an open pool keeps the process alive (migrate.ts, the test run).
export async function closeDb(): Promise<void> {
  const current = cache.laptoplmDb;
  cache.laptoplmDb = undefined;
  await current?.$client.close();
}

// A unique index rejected the write (SQLSTATE 23505), optionally a given one. Here because
// where the code sits is the driver's business: Bun.sql's PostgresError carries it in
// `errno` (`code` is Bun's own), and drizzle wraps that error as its `cause`.
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof SQL.PostgresError && current.errno === "23505") {
      return constraint === undefined || current.constraint === constraint;
    }
  }
  return false;
}

export type Subscription = { unlisten(): Promise<void> };

// Postgres LISTEN, so the job queue waits for NOTIFY without touching Bun.sql itself.
// Bun keeps one connection for all subscriptions and reconnects it when it drops;
// `onListen` runs once the server has acknowledged the LISTEN, and again after every
// reconnect, when notifications sent in between are lost: a caller re-checks then.
// Sending is plain SQL (`SELECT pg_notify(channel, payload)`), which in a transaction is
// delivered on commit.
export async function listen(
  channel: string,
  onNotify: (payload: string) => void,
  onListen?: () => void,
): Promise<Subscription> {
  const subscription = await getDb().$client.listen(channel, onNotify, onListen);
  return { unlisten: () => subscription.unlisten() };
}
