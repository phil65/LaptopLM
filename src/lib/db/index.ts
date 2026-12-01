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
const cache = globalThis as typeof globalThis & { __laptoplmDb?: Db };

// Created on first use, so importing this module needs no DATABASE_URL (builds, unit tests).
export function getDb(): Db {
  cache.__laptoplmDb ??= drizzle({ client: createClient(dbEnv().DATABASE_URL), schema });
  return cache.__laptoplmDb;
}

// Ends the pool: an open pool keeps the process alive (migrate.ts, the test run).
export async function closeDb(): Promise<void> {
  const current = cache.__laptoplmDb;
  cache.__laptoplmDb = undefined;
  await current?.$client.close();
}
