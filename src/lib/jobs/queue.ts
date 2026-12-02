import "server-only";

import { and, asc, desc, eq, inArray, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { alias, type PgUpdateSetSource } from "drizzle-orm/pg-core";

import { getDb, isUniqueViolation, schema, type Db } from "@/lib/db";
import { jobOwner } from "@/lib/usage/owner";

// The job queue on Postgres (the spec's Architecture section): the `job` table, claimed
// with SKIP LOCKED, leased, and fenced by a token. The worker loop is ./worker.ts.

const { job } = schema;

// Wakes idle workers (./worker.ts). Delivered on commit when sent in a transaction.
export const JOBS_CHANNEL = "jobs";

// How long a claim holds a job; the worker renews it every third of that (./worker.ts).
// A worker that dies leaves the job running until the lease runs out and the reaper puts
// it back, so short enough to recover soon, long enough for a slow heartbeat.
export const LEASE_MS = 30_000;

const BACKOFF_BASE_MS = 10_000;
const BACKOFF_MAX_MS = 10 * 60_000;
// Stack traces and long upstream messages don't belong in the row (for the operator: the
// user sees the source's own error, which onFailed writes).
const MAX_ERROR_LENGTH = 2000;

// Done jobs are kept this long (what ran when, for the operator), then deleted by the
// worker's sweep, a batch per run: a backlog shrinks over a few minutes without one long
// statement. Failed ones stay longer, as the evidence of what went wrong, but not forever:
// a user can make failing jobs as fast as the rate limits allow.
export const DONE_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const FAILED_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const PRUNE_BATCH = 500;

export const SUPERSEDED =
  "Superseded: a newer job with the same dedupe key does this work";
export const LEASE_EXPIRED = "The worker running this job stopped responding";

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type Job = schema.Job;
// A job as one claim holds it: `lockedBy` is that claim's token, which every later change
// must present.
export type ClaimedJob = Job & { lockedBy: string };
type Lease = Pick<ClaimedJob, "id" | "lockedBy">;

type EnqueueOptions = {
  // While a job with this key is queued, another request with it queues none: the queued
  // one will see the newest state when it runs. It is due no later than the request's
  // time, with all its attempts again (one waiting out a backoff after failures would
  // otherwise keep the request waiting, up to 10 minutes, with its attempts nearly used).
  // A running one doesn't count (it may have read the old state), so then a new job is
  // queued.
  dedupeKey?: string;
  runAfter?: Date;
  maxAttempts?: number;
  // Takes seconds: ahead of the owner's slow jobs, and in the worker's quick lane.
  quick?: boolean;
  // The caller's transaction, so the job exists exactly when the rows it works on do; the
  // notification then goes out on commit.
  tx?: Tx;
};

// The new job's ID, or null when a queued job with the same dedupe key took the request.
export async function enqueue(
  type: string,
  payload: Record<string, unknown>,
  options: EnqueueOptions = {},
): Promise<string | null> {
  const db = options.tx ?? getDb();
  // In the caller's transaction, which sees the rows it just wrote (a new source).
  const ownerId = await jobOwner(payload, db);
  const [row] = await db
    .insert(job)
    .values({
      type,
      payload,
      ownerId,
      dedupeKey: options.dedupeKey,
      runAfter: options.runAfter,
      maxAttempts: options.maxAttempts,
      quick: options.quick,
    })
    .onConflictDoUpdate({
      target: job.dedupeKey,
      // Names the partial index (job_dedupe_key_queued_idx) as the arbiter.
      targetWhere: sql`${job.status} = 'queued'`,
      set: {
        runAfter: sql`least(${job.runAfter}, excluded.run_after)`,
        attempts: 0,
      },
    })
    // xmax is 0 in a row this statement inserted, the updating transaction's ID otherwise.
    .returning({ id: job.id, inserted: sql<boolean>`xmax = 0` });
  if (!row) throw new Error("The job's insert returned no row");
  await db.execute(sql`SELECT pg_notify(${JOBS_CHANNEL}, '')`);
  return row.inserted ? row.id : null;
}

// The owner's latest claim, for the fair order below. Jobs without an owner (none today:
// every payload names a notebook, a source or an output) have none, and go first.
const ownersLastClaim = sql`(SELECT max(claimed.claimed_at) FROM ${job} AS claimed WHERE claimed.owner_id = ${job.ownerId})`;

// Takes the next due job: running, its attempt counted (so a job that crashes the worker
// every time still runs out of attempts), leased to a fresh token. One statement, so one
// short transaction; SKIP LOCKED lets concurrent claimers pass each other's rows instead
// of waiting or taking the same one.
//
// Owners take turns (security review LIMITS-3): the next job is the oldest of the owner
// whose last claim is the longest ago (never claimed: first), so one user's hundred queued
// jobs hold up someone else's new source for one job, not a hundred. Within the owner's
// turn, quick jobs first: pasted text added with a long PDF doesn't wait minutes for its
// conversion (exploration F9). `quickOnly` is the worker's quick lane, which runs while
// the other lane is busy with a slow job.
export async function claim(
  options: { leaseMs?: number; quickOnly?: boolean } = {},
): Promise<ClaimedJob | null> {
  const leaseMs = options.leaseMs ?? LEASE_MS;
  const db = getDb();
  const next = db
    .select({ id: job.id })
    .from(job)
    .where(
      and(
        eq(job.status, "queued"),
        lte(job.runAfter, sql`now()`),
        options.quickOnly ? eq(job.quick, true) : undefined,
      ),
    )
    .orderBy(
      sql`${ownersLastClaim} ASC NULLS FIRST`,
      desc(job.quick),
      asc(job.runAfter),
      asc(job.createdAt),
    )
    .limit(1)
    .for("update", { skipLocked: true });
  const [row] = await db
    .update(job)
    .set({
      status: "running",
      attempts: sql`${job.attempts} + 1`,
      lockedBy: crypto.randomUUID(),
      lockedUntil: after(leaseMs),
      claimedAt: sql`now()`,
    })
    // A scalar subquery, evaluated once. Under `IN (…)` the planner may run it again per
    // row, and with SKIP LOCKED each run can pick another job: one claim leased several.
    .where(eq(job.id, sql`(${next})`))
    .returning();
  return (row as ClaimedJob | undefined) ?? null;
}

// Every change below matches the claim's token: a worker whose lease ran out (and whose
// job another worker may now run) changes nothing, and learns so from `false`.
function held(lease: Lease) {
  return and(
    eq(job.id, lease.id),
    eq(job.lockedBy, lease.lockedBy),
    eq(job.status, "running"),
  );
}

// Renews the lease. False: it's gone (expired and reaped, or the job was taken over), and
// the worker should stop the job.
export async function heartbeat(
  lease: Lease,
  options: { leaseMs?: number } = {},
): Promise<boolean> {
  const rows = await getDb()
    .update(job)
    .set({ lockedUntil: after(options.leaseMs ?? LEASE_MS) })
    .where(held(lease))
    .returning({ id: job.id });
  return rows.length > 0;
}

export async function complete(lease: Lease): Promise<boolean> {
  const rows = await getDb()
    .update(job)
    .set({ status: "done", lockedBy: null, lockedUntil: null, error: null })
    .where(held(lease))
    .returning({ id: job.id });
  return rows.length > 0;
}

export type FailOutcome = "retrying" | "failed" | "superseded" | "lost";

// Backoff before attempt n + 1 after n failed: 10 s, 20 s, 40 s, … up to 10 minutes.
export function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
}

// A retryable failure goes back to the queue after a backoff while attempts are left; the
// rest fail for good. `error` is what the job's row shows. An unexpected error's message
// can quote the input (a parser's): control characters go, NUL above all, which Postgres
// refuses in text, so the failure couldn't be written and the job would run again.
export async function fail(
  lease: Lease,
  error: string,
  options: { retryable: boolean },
): Promise<FailOutcome> {
  const message = error
    .slice(0, MAX_ERROR_LENGTH)
    .toWellFormed()
    .replaceAll(/\p{Cc}/gu, " ");
  const db = getDb();
  if (options.retryable) {
    const [current] = await db
      .select({ attempts: job.attempts, maxAttempts: job.maxAttempts })
      .from(job)
      .where(held(lease));
    if (!current) return "lost";
    if (current.attempts < current.maxAttempts) {
      const outcome = await requeue(lease.id, held(lease), {
        error: message,
        runAfter: after(backoffMs(current.attempts)),
      });
      return outcome === "queued" ? "retrying" : outcome;
    }
  }
  const rows = await db
    .update(job)
    .set({ status: "failed", lockedBy: null, lockedUntil: null, error: message })
    .where(held(lease))
    .returning({ id: job.id });
  return rows.length > 0 ? "failed" : "lost";
}

export type ReleaseOutcome = "queued" | "superseded" | "lost";

// Gives a job back unfinished (the worker shuts down): queued again at once, and the
// attempt its claim counted is taken back, since the job didn't fail.
export function release(lease: Lease): Promise<ReleaseOutcome> {
  return requeue(lease.id, held(lease), {
    attempts: sql`${job.attempts} - 1`,
    runAfter: sql`now()`,
  });
}

// Puts running jobs whose lease ran out back in the queue (their attempt stays counted),
// or fails them when that was their last. Row by row: one job that can't go back (a
// newer duplicate is queued: it's superseded instead) must not hold up the others, and a
// single UPDATE over all of them would fail as a whole on that conflict. Newest first:
// of two expired jobs with one dedupe key, the newer goes back and the older gives way.
// `onFailed` hears of each job failed here, after the write (the worker calls the type's
// own onFailed: the source the job worked on shows the error).
export async function reapExpired(
  options: {
    onFailed?: (failed: Pick<Job, "id" | "type" | "payload">) => Promise<void>;
  } = {},
): Promise<{
  requeued: number;
  failed: number;
  superseded: number;
}> {
  const counts = { requeued: 0, failed: 0, superseded: 0 };
  const db = getDb();
  const expired = await db
    .select({
      id: job.id,
      type: job.type,
      payload: job.payload,
      lockedBy: job.lockedBy,
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
    })
    .from(job)
    .where(and(eq(job.status, "running"), lt(job.lockedUntil, sql`now()`)))
    .orderBy(desc(job.createdAt), desc(job.id));
  for (const row of expired) {
    if (!row.lockedBy) continue;
    // Still expired and still that claim's: a heartbeat or a finish in between wins.
    const where = and(
      held({ id: row.id, lockedBy: row.lockedBy }),
      lt(job.lockedUntil, sql`now()`),
    );
    if (row.attempts >= row.maxAttempts) {
      // oxlint-disable-next-line no-await-in-loop -- row by row, on purpose (above)
      const rows = await db
        .update(job)
        .set({
          status: "failed",
          lockedBy: null,
          lockedUntil: null,
          error: LEASE_EXPIRED,
        })
        .where(where)
        .returning({ id: job.id });
      counts.failed += rows.length;
      if (rows.length > 0) {
        // oxlint-disable-next-line no-await-in-loop -- row by row, on purpose (above)
        await options.onFailed?.({ id: row.id, type: row.type, payload: row.payload });
      }
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- row by row, on purpose (above)
    const outcome = await requeue(row.id, where, {
      error: LEASE_EXPIRED,
      runAfter: sql`now()`,
    });
    if (outcome === "queued") counts.requeued++;
    if (outcome === "superseded") counts.superseded++;
  }
  return counts;
}

// Back to queued. The dedupe index covers queued jobs only, so this collides (23505) when
// another job with the same key is queued; both would do the same work, so one is done,
// marked superseded. The newer one stays (created later, then by ID: its request saw the
// fresher state, and its attempts and run time are its own), whichever came back first:
// two jobs with one key can run at once, and the older may have been requeued first.
async function requeue(
  id: string,
  where: SQL | undefined,
  values: PgUpdateSetSource<typeof job>,
): Promise<ReleaseOutcome> {
  const db = getDb();
  const queued = alias(job, "queued");
  // Each round requeues this job or settles one collision; more than a few means jobs
  // with this key keep arriving faster than we can tell them apart.
  for (let round = 0; round < 5; round++) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- retried after a collision
      const rows = await db
        .update(job)
        .set({ ...values, status: "queued", lockedBy: null, lockedUntil: null })
        .where(where)
        .returning({ id: job.id });
      return rows.length > 0 ? "queued" : "lost";
    } catch (error) {
      if (!isUniqueViolation(error, "job_dedupe_key_queued_idx")) throw error;
    }
    // Statements of their own, no transaction: the failed UPDATE would have aborted it.
    // oxlint-disable-next-line no-await-in-loop -- retried after a collision
    const [other] = await db
      .select({
        id: queued.id,
        newer: sql<boolean>`(${queued.createdAt}, ${queued.id}) > (${job.createdAt}, ${job.id})`,
      })
      .from(job)
      .innerJoin(
        queued,
        and(
          eq(queued.dedupeKey, job.dedupeKey),
          eq(queued.status, "queued"),
          // Not the job itself: another requeue of it (the reaper's and a failure's) may
          // have won in between, and it would supersede itself.
          ne(queued.id, job.id),
        ),
      )
      .where(eq(job.id, id));
    // Claimed in between (or requeued by another): no collision any more.
    if (!other) continue;
    if (other.newer) {
      // oxlint-disable-next-line no-await-in-loop -- at most once, then done
      const rows = await db
        .update(job)
        .set({ status: "done", lockedBy: null, lockedUntil: null, error: SUPERSEDED })
        .where(where)
        .returning({ id: job.id });
      return rows.length > 0 ? "superseded" : "lost";
    }
    // The queued one is older: it gives way (unless claimed meanwhile), then try again.
    // oxlint-disable-next-line no-await-in-loop -- retried after a collision
    await db
      .update(job)
      .set({ status: "done", error: SUPERSEDED })
      .where(and(eq(job.id, other.id), eq(job.status, "queued")));
  }
  throw new Error(`Job ${id} keeps colliding with others of its dedupe key`);
}

type PayloadKey = "sourceId" | "notebookId" | "outputId";

/**
 * A payload field that names what a job works on, as the expression indexes on `job`
 * have it (src/lib/db/schema.ts). Compare with this: another spelling (the key as a
 * parameter, `payload ->> $1`) doesn't match the index, and the table is scanned.
 */
export function payloadField(key: PayloadKey): SQL {
  switch (key) {
    case "sourceId":
      return sql`(${job.payload} ->> 'sourceId')`;
    case "notebookId":
      return sql`(${job.payload} ->> 'notebookId')`;
    case "outputId":
      return sql`(${job.payload} ->> 'outputId')`;
  }
}

/** Deletes up to `limit` done jobs older than the retention, oldest first; how many. */
export async function pruneDone(
  options: { olderThanMs?: number; failedOlderThanMs?: number; limit?: number } = {},
): Promise<number> {
  const olderThanMs = options.olderThanMs ?? DONE_RETENTION_MS;
  const failedOlderThanMs = options.failedOlderThanMs ?? FAILED_RETENTION_MS;
  const db = getDb();
  const before = (ms: number) =>
    lt(job.updatedAt, sql`now() - make_interval(secs => ${ms / 1000}::double precision)`);
  // Nothing changes a done or failed job any more (a retry queues a new one), so no lock
  // to skip: the subquery may run once or per row, it finds the same rows.
  const old = db
    .select({ id: job.id })
    .from(job)
    .where(
      or(
        and(eq(job.status, "done"), before(olderThanMs)),
        and(eq(job.status, "failed"), before(failedOlderThanMs)),
      ),
    )
    .orderBy(asc(job.updatedAt))
    .limit(options.limit ?? PRUNE_BATCH);
  const rows = await db.delete(job).where(inArray(job.id, old)).returning({ id: job.id });
  return rows.length;
}

// The database's clock, not this process's: every lease is compared with now() there.
function after(ms: number) {
  return sql`now() + make_interval(secs => ${ms / 1000}::double precision)`;
}
