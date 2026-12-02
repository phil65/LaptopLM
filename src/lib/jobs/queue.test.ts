import { beforeEach, describe, expect, test } from "bun:test";

import { eq, inArray, sql } from "drizzle-orm";

import { aroundNextSelect } from "../../../test/races";
import { createTestUser } from "../../../test/users";

import { getDb, listen, schema } from "@/lib/db";
import { createNotebook } from "@/lib/notebooks/queries";
import { addTextSource } from "@/lib/sources/queries";

import {
  backoffMs,
  claim,
  complete,
  enqueue,
  fail,
  heartbeat,
  JOBS_CHANNEL,
  LEASE_EXPIRED,
  payloadField,
  PRUNE_BATCH,
  pruneDone,
  reapExpired,
  release,
  SUPERSEDED,
  type ClaimedJob,
} from "./queue";

// claim() takes any due job, so each test starts from an empty queue. Test files run one
// after another in this run's own database (test/preload.ts).
beforeEach(async () => {
  await getDb().delete(schema.job);
});

async function row(id: string): Promise<schema.Job> {
  const [found] = await getDb().select().from(schema.job).where(eq(schema.job.id, id));
  return found!;
}

async function claimed(): Promise<ClaimedJob> {
  const job = await claim();
  expect(job).not.toBeNull();
  return job!;
}

// The lease runs out without waiting for it.
async function expireLease(id: string): Promise<void> {
  await getDb()
    .update(schema.job)
    .set({ lockedUntil: sql`now() - interval '1 second'` })
    .where(eq(schema.job.id, id));
}

// Due now without waiting out the backoff.
async function makeDue(id: string): Promise<void> {
  await getDb()
    .update(schema.job)
    .set({ runAfter: sql`now()` })
    .where(eq(schema.job.id, id));
}

describe("enqueue", () => {
  test("queues a job and notifies the workers", async () => {
    const notification = Promise.withResolvers<void>();
    const subscription = await listen(JOBS_CHANNEL, () => notification.resolve());
    try {
      const id = await enqueue("noop", { ms: 1 });
      expect(id).not.toBeNull();
      await notification.promise;
      const job = await row(id!);
      expect(job).toMatchObject({
        type: "noop",
        payload: { ms: 1 },
        status: "queued",
        attempts: 0,
        maxAttempts: 3,
      });
    } finally {
      await subscription.unlisten();
    }
  });

  test("in a transaction, the job exists only if it commits", async () => {
    await getDb()
      .transaction(async (tx) => {
        await enqueue("noop", {}, { tx });
        throw new Error("rollback");
      })
      .catch(() => {});
    expect(await getDb().select().from(schema.job)).toEqual([]);
  });

  test("ignores a duplicate while one is queued, but not while one runs", async () => {
    const dedupeKey = `key-${crypto.randomUUID()}`;
    const first = await enqueue("noop", {}, { dedupeKey });
    expect(await enqueue("noop", {}, { dedupeKey })).toBeNull();

    const running = await claimed();
    expect(running.id).toBe(first!);
    // The running job may have read the old state: a new request must still queue one.
    const second = await enqueue("noop", {}, { dedupeKey });
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    expect(await enqueue("noop", {}, { dedupeKey })).toBeNull();
  });

  test("a duplicate brings a job waiting out a backoff forward, with fresh attempts (M1 review)", async () => {
    const dedupeKey = `key-${crypto.randomUUID()}`;
    const first = await enqueue("noop", {}, { dedupeKey });
    expect(await fail(await claimed(), "transient", { retryable: true })).toBe(
      "retrying",
    );
    expect(await claim()).toBeNull();

    const notification = Promise.withResolvers<void>();
    const subscription = await listen(JOBS_CHANNEL, () => notification.resolve());
    try {
      expect(await enqueue("noop", {}, { dedupeKey })).toBeNull();
      await notification.promise;
    } finally {
      await subscription.unlisten();
    }
    // Due now, all its attempts again: the request is a new one.
    const job = await claimed();
    expect(job.id).toBe(first!);
    expect(job.attempts).toBe(1);
  });

  test("a duplicate never delays a queued job", async () => {
    const dedupeKey = `key-${crypto.randomUUID()}`;
    const first = await enqueue("noop", {}, { dedupeKey });
    const later = new Date(Date.now() + 60_000);
    expect(await enqueue("noop", {}, { dedupeKey, runAfter: later })).toBeNull();
    expect((await claimed()).id).toBe(first!);
  });

  test("other keys and no key never collide", async () => {
    expect(await enqueue("noop", {}, { dedupeKey: "a" })).not.toBeNull();
    expect(await enqueue("noop", {}, { dedupeKey: "b" })).not.toBeNull();
    expect(await enqueue("noop", {})).not.toBeNull();
    expect(await enqueue("noop", {})).not.toBeNull();
  });
});

describe("claim", () => {
  test("leases the job to a fresh token and counts the attempt", async () => {
    const id = await enqueue("noop", {});
    const job = await claimed();
    expect(job.id).toBe(id!);
    expect(job.status).toBe("running");
    expect(job.attempts).toBe(1);
    expect(job.lockedBy).toMatch(/^[0-9a-f-]{36}$/);
    expect(job.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    expect(await claim()).toBeNull();
  });

  test("waits for a delayed job's time", async () => {
    await enqueue("noop", {}, { runAfter: new Date(Date.now() + 60_000) });
    expect(await claim()).toBeNull();
  });

  test("two concurrent claimers never get the same job", async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 30; i++) ids.add((await enqueue("noop", { i }))!);

    const got: string[] = [];
    async function claimer(): Promise<void> {
      for (;;) {
        const job = await claim();
        if (!job) return;
        got.push(job.id);
      }
    }
    await Promise.all(Array.from({ length: 6 }, claimer));

    expect(got).toHaveLength(30);
    expect(new Set(got)).toEqual(ids);
    // And each claim leased exactly its one job: none is running unseen.
    const running = await getDb()
      .select({ id: schema.job.id })
      .from(schema.job)
      .where(eq(schema.job.status, "running"));
    expect(running).toHaveLength(30);
  });
});

// Security review LIMITS-3: one user's many queued jobs held up everyone else's.
// A notebook of a new user: what a job's payload names to give it that owner.
async function owner(): Promise<string> {
  const user = await createTestUser();
  return (await createNotebook(user.id)).id;
}

describe("owners take turns", () => {
  test("a job's owner comes from what its payload names", async () => {
    const user = await createTestUser();
    const notebook = await createNotebook(user.id);
    const source = await addTextSource(user.id, notebook.id, { text: "Some text." });
    await getDb().delete(schema.job);
    const ids = [
      await enqueue("noop", { notebookId: notebook.id }),
      await enqueue("noop", { sourceId: source.id }),
      await enqueue("noop", {}),
    ];
    const owners = await Promise.all(ids.map(async (id) => (await row(id!)).ownerId));
    expect(owners).toEqual([user.id, user.id, null]);
  });

  test("the owner whose last claim is the oldest goes next", async () => {
    const heavy = await owner();
    const light = await owner();
    for (let i = 0; i < 4; i++) await enqueue("noop", { notebookId: heavy, i });
    await enqueue("noop", { notebookId: light });
    const order: string[] = [];
    for (let job = await claim(); job; job = await claim()) {
      order.push(job.payload["notebookId"] === heavy ? "heavy" : "light");
    }
    // FIFO would have been heavy ×4, then light.
    expect(order).toEqual(["heavy", "light", "heavy", "heavy", "heavy"]);
  });

  test("a newcomer goes before an owner who just had a turn", async () => {
    const heavy = await owner();
    for (let i = 0; i < 3; i++) await enqueue("noop", { notebookId: heavy, i });
    await claimed();
    const newcomer = await owner();
    await enqueue("noop", { notebookId: newcomer });
    expect((await claimed()).payload["notebookId"]).toBe(newcomer);
  });

  test("concurrent claimers with several owners never get the same job", async () => {
    const owners = await Promise.all([owner(), owner(), owner()]);
    const ids = new Set<string>();
    for (const notebookId of owners) {
      for (let i = 0; i < 10; i++) ids.add((await enqueue("noop", { notebookId, i }))!);
    }
    const got: string[] = [];
    async function claimer(): Promise<void> {
      for (let job = await claim(); job; job = await claim()) got.push(job.id);
    }
    await Promise.all(Array.from({ length: 6 }, claimer));
    expect(got).toHaveLength(30);
    expect(new Set(got)).toEqual(ids);
  });
});

describe("quick jobs (exploration F9)", () => {
  test("within an owner's turn, quick jobs go before slow ones", async () => {
    const notebookId = await owner();
    await enqueue("noop", { notebookId, name: "pdf" });
    await enqueue("noop", { notebookId, name: "text" }, { quick: true });
    await enqueue("noop", { notebookId, name: "url" }, { quick: true });
    const order: unknown[] = [];
    for (let job = await claim(); job; job = await claim())
      order.push(job.payload["name"]);
    expect(order).toEqual(["text", "url", "pdf"]);
  });

  test("the owners' turns still come first", async () => {
    const heavy = await owner();
    const light = await owner();
    await enqueue("noop", { notebookId: heavy, name: "heavy-text" }, { quick: true });
    await enqueue("noop", { notebookId: heavy, name: "heavy-text-2" }, { quick: true });
    await enqueue("noop", { notebookId: light, name: "light-pdf" });
    const order: unknown[] = [];
    for (let job = await claim(); job; job = await claim())
      order.push(job.payload["name"]);
    expect(order).toEqual(["heavy-text", "light-pdf", "heavy-text-2"]);
  });

  test("the quick lane claims only quick jobs", async () => {
    const notebookId = await owner();
    await enqueue("noop", { notebookId, name: "pdf" });
    expect(await claim({ quickOnly: true })).toBeNull();
    await enqueue("noop", { notebookId, name: "text" }, { quick: true });
    expect((await claim({ quickOnly: true }))?.payload["name"]).toBe("text");
    expect(await claim({ quickOnly: true })).toBeNull();
    expect((await claim())?.payload["name"]).toBe("pdf");
  });
});

describe("fencing", () => {
  test("a stale worker can't touch a job after it was reclaimed", async () => {
    await enqueue("noop", {});
    const stale = await claimed();
    await expireLease(stale.id);
    expect(await reapExpired()).toEqual({ requeued: 1, failed: 0, superseded: 0 });
    const fresh = await claimed();
    expect(fresh.id).toBe(stale.id);
    expect(fresh.lockedBy).not.toBe(stale.lockedBy);

    expect(await heartbeat(stale)).toBe(false);
    expect(await complete(stale)).toBe(false);
    expect(await fail(stale, "boom", { retryable: true })).toBe("lost");
    expect(await fail(stale, "boom", { retryable: false })).toBe("lost");
    expect(await release(stale)).toBe("lost");
    expect(await row(fresh.id)).toMatchObject({
      status: "running",
      lockedBy: fresh.lockedBy,
      attempts: 2,
    });

    expect(await complete(fresh)).toBe(true);
    expect(await row(fresh.id)).toMatchObject({
      status: "done",
      lockedBy: null,
      lockedUntil: null,
    });
    // Done is final: the token is gone with the lease.
    expect(await complete(fresh)).toBe(false);
  });

  test("a heartbeat renews the lease", async () => {
    await enqueue("noop", {});
    const job = await claim({ leaseMs: 1000 });
    expect(await heartbeat(job!, { leaseMs: 120_000 })).toBe(true);
    const renewed = await row(job!.id);
    expect(renewed.lockedUntil!.getTime()).toBeGreaterThan(Date.now() + 60_000);
  });
});

describe("reapExpired", () => {
  test("puts an expired lease back in the queue, its attempt counted", async () => {
    await enqueue("noop", {});
    const job = await claimed();
    await expireLease(job.id);
    expect(await reapExpired()).toEqual({ requeued: 1, failed: 0, superseded: 0 });
    expect(await row(job.id)).toMatchObject({
      status: "queued",
      attempts: 1,
      lockedBy: null,
      error: LEASE_EXPIRED,
    });
    const again = await claimed();
    expect(again.id).toBe(job.id);
    expect(again.attempts).toBe(2);
  });

  test("leaves live leases alone", async () => {
    await enqueue("noop", {});
    const job = await claimed();
    expect(await reapExpired()).toEqual({ requeued: 0, failed: 0, superseded: 0 });
    expect((await row(job.id)).status).toBe("running");
  });

  test("fails a job whose last attempt's lease expired", async () => {
    await enqueue("noop", {}, { maxAttempts: 1 });
    const job = await claimed();
    await expireLease(job.id);
    expect(await reapExpired()).toEqual({ requeued: 0, failed: 1, superseded: 0 });
    expect(await row(job.id)).toMatchObject({ status: "failed", error: LEASE_EXPIRED });
  });

  test("row by row: a collision supersedes one, the others still go back", async () => {
    const dedupeKey = `key-${crypto.randomUUID()}`;
    await enqueue("noop", {}, { dedupeKey });
    await enqueue("noop", {});
    const first = await claimed();
    const second = await claimed();
    const newer = await enqueue("noop", {}, { dedupeKey });
    const colliding = first.dedupeKey === dedupeKey ? first : second;
    const other = colliding === first ? second : first;
    await expireLease(first.id);
    await expireLease(second.id);

    expect(await reapExpired()).toEqual({ requeued: 1, failed: 0, superseded: 1 });
    expect(await row(colliding.id)).toMatchObject({ status: "done", error: SUPERSEDED });
    expect((await row(other.id)).status).toBe("queued");
    expect((await row(newer!)).status).toBe("queued");
  });
});

describe("fail", () => {
  test("retries with a backoff, then fails for good", async () => {
    const id = await enqueue("noop", {}, { maxAttempts: 2 });
    const first = await claimed();
    expect(await fail(first, "transient", { retryable: true })).toBe("retrying");
    const retrying = await row(id!);
    expect(retrying).toMatchObject({
      status: "queued",
      attempts: 1,
      error: "transient",
      lockedBy: null,
    });
    // The database's clock decides; a few seconds of slack for the round trips.
    expect(retrying.runAfter.getTime()).toBeGreaterThan(Date.now() + 5000);
    expect(await claim()).toBeNull();

    await makeDue(id!);
    const second = await claimed();
    expect(second.attempts).toBe(2);
    expect(await fail(second, "transient again", { retryable: true })).toBe("failed");
    expect(await row(id!)).toMatchObject({
      status: "failed",
      attempts: 2,
      error: "transient again",
      lockedBy: null,
      lockedUntil: null,
    });
  });

  test("a permanent failure fails at once", async () => {
    const id = await enqueue("noop", {});
    const job = await claimed();
    expect(await fail(job, "no such source", { retryable: false })).toBe("failed");
    expect(await row(id!)).toMatchObject({ status: "failed", attempts: 1 });
  });

  test("a retry superseded by a newer queued job with the same key", async () => {
    const dedupeKey = `key-${crypto.randomUUID()}`;
    const old = await enqueue("noop", {}, { dedupeKey });
    const job = await claimed();
    const newer = await enqueue("noop", {}, { dedupeKey });

    expect(await fail(job, "transient", { retryable: true })).toBe("superseded");
    expect(await row(old!)).toMatchObject({
      status: "done",
      error: SUPERSEDED,
      lockedBy: null,
    });
    expect((await row(newer!)).status).toBe("queued");
  });

  test("an error with NUL or other control characters is still written (M1 review)", async () => {
    // Postgres refuses NUL in text: the failure couldn't be recorded, and the job ran
    // again after its lease expired, until its attempts were used up.
    await enqueue("noop", {});
    const job = await claimed();
    expect(await fail(job, "bad\0byte\u0007 from a parser", { retryable: false })).toBe(
      "failed",
    );
    expect((await row(job.id)).error).toBe("bad byte  from a parser");
  });

  test("keeps long errors short", async () => {
    const id = await enqueue("noop", {});
    await fail(await claimed(), "x".repeat(10_000), { retryable: false });
    expect((await row(id!)).error).toHaveLength(2000);
  });
});

// Two jobs with one key can run at once (the index covers queued jobs only).
async function twoRunning(): Promise<{ older: ClaimedJob; newer: ClaimedJob }> {
  const dedupeKey = `key-${crypto.randomUUID()}`;
  await enqueue("noop", {}, { dedupeKey });
  const older = await claimed();
  await enqueue("noop", {}, { dedupeKey });
  const newer = await claimed();
  expect(newer.id).not.toBe(older.id);
  return { older, newer };
}

describe("supersede: the newer of two jobs with one key stays", () => {
  test("the older one requeued first, then the newer released", async () => {
    const { older, newer } = await twoRunning();
    expect(await fail(older, "transient", { retryable: true })).toBe("retrying");
    expect(await release(newer)).toBe("queued");
    expect(await row(older.id)).toMatchObject({ status: "done", error: SUPERSEDED });
    expect(await row(newer.id)).toMatchObject({ status: "queued", attempts: 0 });
  });

  test("the newer one requeued first, then the older one fails over to it", async () => {
    const { older, newer } = await twoRunning();
    expect(await release(newer)).toBe("queued");
    expect(await fail(older, "transient", { retryable: true })).toBe("superseded");
    expect(await row(older.id)).toMatchObject({ status: "done", error: SUPERSEDED });
    expect((await row(newer.id)).status).toBe("queued");
  });

  test("the reaper takes the newer one back, whatever the scan order", async () => {
    const { older, newer } = await twoRunning();
    await expireLease(older.id);
    await expireLease(newer.id);
    expect(await reapExpired()).toEqual({ requeued: 1, failed: 0, superseded: 1 });
    expect(await row(older.id)).toMatchObject({ status: "done", error: SUPERSEDED });
    expect((await row(newer.id)).status).toBe("queued");
  });

  test("the same created_at: the ID decides", async () => {
    const { older, newer } = await twoRunning();
    const at = new Date("2026-01-01T00:00:00Z");
    await getDb()
      .update(schema.job)
      .set({ createdAt: at })
      .where(inArray(schema.job.id, [older.id, newer.id]));
    const [low, high] = [older, newer].toSorted((a, b) => (a.id < b.id ? -1 : 1));
    expect(await fail(low!, "transient", { retryable: true })).toBe("retrying");
    expect(await release(high!)).toBe("queued");
    expect((await row(low!.id)).status).toBe("done");
    expect((await row(high!.id)).status).toBe("queued");
  });
});

describe("requeue racing another requeue of the same job", () => {
  test("the job never supersedes itself (M1 review)", async () => {
    const { older, newer } = await twoRunning();
    expect(await fail(older, "transient", { retryable: true })).toBe("retrying");
    // The release's requeue of `newer` collides with `older`; before it looks up the
    // collision, the reaper (its lease had run out) supersedes `older` and requeues
    // `newer`. The lookup then finds `newer` itself queued.
    aroundNextSelect(schema.job, "before", async () => {
      await getDb()
        .update(schema.job)
        .set({ status: "done", error: SUPERSEDED })
        .where(eq(schema.job.id, older.id));
      await getDb()
        .update(schema.job)
        .set({ status: "queued", lockedBy: null, lockedUntil: null })
        .where(eq(schema.job.id, newer.id));
    });
    expect(await release(newer)).toBe("lost");
    expect((await row(newer.id)).status).toBe("queued");
    expect((await row(older.id)).status).toBe("done");
  });
});

describe("release", () => {
  test("puts the job back without counting an attempt", async () => {
    const id = await enqueue("noop", {});
    const job = await claimed();
    expect(job.attempts).toBe(1);
    expect(await release(job)).toBe("queued");
    expect(await row(id!)).toMatchObject({
      status: "queued",
      attempts: 0,
      lockedBy: null,
      lockedUntil: null,
    });
    // Due at once, for the next worker.
    expect((await claimed()).id).toBe(id!);
  });

  test("superseded when a newer job with the same key is queued", async () => {
    const dedupeKey = `key-${crypto.randomUUID()}`;
    const old = await enqueue("noop", {}, { dedupeKey });
    const job = await claimed();
    await enqueue("noop", {}, { dedupeKey });
    expect(await release(job)).toBe("superseded");
    expect(await row(old!)).toMatchObject({ status: "done", error: SUPERSEDED });
  });
});

test("backoff doubles from 10 s up to 10 minutes", () => {
  expect([1, 2, 3, 4].map(backoffMs)).toEqual([10_000, 20_000, 40_000, 80_000]);
  expect(backoffMs(30)).toBe(600_000);
});

// The IDs of the jobs in the table.
async function left(): Promise<string[]> {
  return (await getDb().select({ id: schema.job.id }).from(schema.job)).map(
    (job) => job.id,
  );
}

describe("pruneDone", () => {
  const DAY_MS = 24 * 60 * 60_000;

  // A job in `status` that last changed `daysAgo` days ago.
  async function aged(status: schema.Job["status"], daysAgo: number): Promise<string> {
    const [created] = await getDb()
      .insert(schema.job)
      .values({ type: "noop", status })
      .returning({ id: schema.job.id });
    await getDb()
      .update(schema.job)
      .set({ updatedAt: new Date(Date.now() - daysAgo * DAY_MS) })
      .where(eq(schema.job.id, created!.id));
    return created!.id;
  }

  test("deletes done jobs past a week, failed ones past a month; the rest stays", async () => {
    const old = await aged("done", 8);
    const recent = await aged("done", 6);
    const failed = await aged("failed", 29);
    const oldFailed = await aged("failed", 31);
    const queued = await aged("queued", 60);
    const running = await aged("running", 60);

    expect(await pruneDone()).toBe(2);
    expect(await left()).not.toContain(old);
    expect(await left()).not.toContain(oldFailed);
    expect((await left()).toSorted()).toEqual(
      [recent, failed, queued, running].toSorted(),
    );
    expect(await pruneDone()).toBe(0);
  });

  test("a batch at a time, oldest first", async () => {
    expect(PRUNE_BATCH).toBe(500);
    await aged("done", 30);
    await aged("done", 20);
    const old = await aged("done", 10);

    expect(await pruneDone({ limit: 2 })).toBe(2);
    expect(await left()).toEqual([old]);
    expect(await pruneDone({ limit: 2 })).toBe(1);
    expect(await left()).toEqual([]);
  });
});

describe("payload indexes", () => {
  test("the payload fields the queries compare are the indexed expressions", async () => {
    for (const [key, index] of [
      ["sourceId", "job_payload_source_id_idx"],
      ["notebookId", "job_payload_notebook_id_idx"],
    ] as const) {
      // With sequential scans priced out, the planner takes the index if it matches.
      const plan = await getDb().transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        return tx.execute(
          sql`EXPLAIN SELECT 1 FROM ${schema.job} WHERE ${payloadField(key)} = ${crypto.randomUUID()}`,
        );
      });
      expect(JSON.stringify(plan)).toContain(index);
    }
  });
});
