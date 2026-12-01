import "server-only";

import { createClient } from "./index";

// Creating and dropping whole databases, for the test run's own database (test/preload.ts).
// Not for the app: it never needs more than the database DATABASE_URL names.

const NAME = /^[a-z_][a-z0-9_]{0,62}$/;

// CREATE/DROP DATABASE take no parameters, so the name goes into the statement: only
// plain lowercase identifiers are accepted.
function checkName(name: string): string {
  if (!NAME.test(name)) throw new Error(`Invalid database name: ${name}`);
  return name;
}

// The same server and credentials, another database.
export function databaseUrl(serverUrl: string, name: string): string {
  const url = new URL(serverUrl);
  url.pathname = `/${checkName(name)}`;
  return url.toString();
}

// Through the maintenance database `postgres`: the URL's own database may not exist (a
// fresh CI server), and one can't drop the database one is connected to.
async function onServer(serverUrl: string, statement: string): Promise<void> {
  const sql = createClient(databaseUrl(serverUrl, "postgres"), { max: 1 });
  try {
    await sql.unsafe(statement);
  } finally {
    await sql.close();
  }
}

export async function createDatabase(serverUrl: string, name: string): Promise<void> {
  await onServer(serverUrl, `CREATE DATABASE "${checkName(name)}"`);
}

// FORCE ends connections that are still open (a test that forgot to close its pool).
export async function dropDatabase(serverUrl: string, name: string): Promise<void> {
  await onServer(serverUrl, `DROP DATABASE IF EXISTS "${checkName(name)}" WITH (FORCE)`);
}
