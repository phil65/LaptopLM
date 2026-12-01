import { sql } from "drizzle-orm";
import { connection } from "next/server";

import { getDb } from "@/lib/db";
import { observabilityEnv } from "@/lib/env";

const headers = { "Cache-Control": "no-store" };

// Below the container healthcheck's 5 s: the first query after Postgres went away can
// hang for 15 s or more before it fails (seen with compose), and the check should answer.
// A race, not a driver option: Bun.sql's connectionTimeout applies to the whole shared
// pool, and a statement_timeout wouldn't cover the hang (it's the connection, not the query).
const TIMEOUT_MS = 3000;

// One ping at a time, shared by concurrent requests: the endpoint is public, and a flood
// of them must not take up the pool's connections (a timed-out query keeps its own).
let inFlight: Promise<void> | undefined;

async function pingOnce(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`No answer within ${TIMEOUT_MS} ms`)),
      TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([getDb().execute(sql`select 1`), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function ping(): Promise<void> {
  inFlight ??= pingOnce().finally(() => {
    inFlight = undefined;
  });
  return inFlight;
}

// For the container healthcheck (and deploy.sh): up means the database answers. The
// commit tells deploy.sh that the new version is the one answering.
export async function GET() {
  // With Cache Components a GET route is prerendered at build time, where there is no
  // database; this makes it run per request.
  await connection();
  try {
    await ping();
    return Response.json(
      { ok: true, commit: observabilityEnv().APP_COMMIT ?? null },
      { headers },
    );
  } catch (error) {
    // The reason goes to the log only: the endpoint is public.
    console.error("Health check failed:", error);
    return Response.json({ ok: false }, { status: 503, headers });
  }
}
