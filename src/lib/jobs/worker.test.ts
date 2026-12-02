import { beforeEach, describe, expect, test } from "bun:test";

import { setTimeout as sleep } from "node:timers/promises";

import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/lib/db";
import { createNotebook } from "@/lib/notebooks/queries";
import { currentTrace } from "@/lib/usage/scope";

import { createTestUser } from "../../../test/users";

import { claim, enqueue, type ClaimedJob } from "./queue";
import {
  createRegistry,
  defineJob,
  JobError,
  noopJob,
  type JobContext,
} from "./registry";
import { runJob, runWorker, type WorkerOptions } from "./worker";

// As in queue.test.ts: the worker takes any due job, so each test starts empty.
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

// A handler the test controls: it reports each start and waits for the test (or its
// signal).
function controlled() {
  const starts: JobContext[] = [];
  let started = Promise.withResolvers<JobContext>();
  let finished = Promise.withResolvers<void>();
  const definition = defineJob({
    type: "controlled",
    payload: z.object({ n: z.number() }),
    run(_payload, context) {
      starts.push(context);
      started.resolve(context);
      finished = Promise.withResolvers<void>();
      context.signal.addEventListener("abort", () =>
        finished.reject(context.signal.reason),
      );
      return finished.promise;
    },
  });
  return {
    definition,
    starts,
    nextStart: () => {
      started = Promise.withResolvers<JobContext>();
      return started.promise;
    },
    finish: () => finished.resolve(),
  };
}

// A handler that ignores its signal: it only ends after `ms`.
function stubborn(ms: number, timeoutMs?: number) {
  return defineJob({
    type: "stubborn",
    payload: z.object({}),
    timeoutMs,
    run: () => sleep(ms),
  });
}

// A handler that obeys its signal, then takes `ms` to clean up (a subprocess to end, a
// write to roll back).
function unwinding(ms: number, events: string[] = []) {
  return defineJob({
    type: "unwinding",
    payload: z.object({}),
    async run(_payload, { signal }) {
      await sleep(60_000, undefined, { signal }).catch(() => {});
      await sleep(ms);
      events.push("unwound");
      signal.throwIfAborted();
    },
  });
}

function options(overrides: Partial<WorkerOptions> = {}): WorkerOptions {
  return {
    registry: createRegistry([noopJob]),
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("runJob", () => {
  test("completes a job whose handler succeeds", async () => {
    const id = await enqueue("noop", { ms: 1 });
    expect(await runJob(await claimed(), options())).toBe("done");
    expect((await row(id!)).status).toBe("done");
  });

  test("traceJob wraps the handler, told the job's notebook and owner", async () => {
    const user = await createTestUser();
    const notebook = await createNotebook(user.id);
    let seen: ReturnType<typeof currentTrace> | undefined;
    const traced = defineJob({
      type: "studio-traced",
      payload: z.object({ notebookId: z.string() }),
      run: async () => {
        seen = currentTrace();
      },
    });
    const calls: unknown[] = [];
    const id = await enqueue("studio-traced", { notebookId: notebook.id });
    const outcome = await runJob(
      await claimed(),
      options({
        registry: createRegistry([traced]),
        traceJob: (job, about, run) => {
          calls.push({ type: job.type, about });
          return run();
        },
      }),
    );
    expect(outcome).toBe("done");
    const about = { jobId: id!, notebookId: notebook.id, userId: user.id };
    expect(calls).toEqual([{ type: "studio-traced", about }]);
    // The model calls' telemetry (src/lib/ai/telemetry.ts) names them.
    expect(seen).toEqual({ feature: "studio-traced", ...about });
  });

  test("a job cut while its trace is looked up never starts its handler (review)", async () => {
    let ran = false;
    const slow = defineJob({
      type: "studio-slow",
      payload: z.object({ outputId: z.string() }),
      timeoutMs: 1,
      run: async () => {
        ran = true;
      },
    });
    await enqueue("studio-slow", { outputId: crypto.randomUUID() });
    const job = await claimed();
    // The lookup (src/lib/usage/owner.ts) waits for the table until the job timed out.
    const locked = Promise.withResolvers<void>();
    const unlock = Promise.withResolvers<void>();
    const holder = getDb().transaction(async (tx) => {
      await tx.execute(sql`lock table studio_output in access exclusive mode`);
      locked.resolve();
      await unlock.promise;
    });
    await locked.promise;
    const outcome = await runJob(
      job,
      options({
        registry: createRegistry([slow]),
        abortGraceMs: 0,
        traceJob: async (_job, _about, run) => run(),
      }),
    );
    unlock.resolve();
    await holder;
    expect(outcome).toBe("retrying");
    await sleep(100);
    expect(ran).toBe(false);
  });

  test("a job's reported error comes with the job, for its trace (review)", async () => {
    const failing = defineJob({
      type: "failing",
      payload: z.object({}),
      run: async () => {
        throw new Error("boom");
      },
    });
    await enqueue("failing", {});
    const job = await claimed();
    const reports: [unknown, unknown][] = [];
    await runJob(
      job,
      options({
        registry: createRegistry([failing]),
        onError: (error, about) => reports.push([error, about]),
      }),
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]?.[1]).toBe(job);
  });

  test("traceJob without a notebook in the payload: the job alone", async () => {
    const calls: unknown[] = [];
    const id = await enqueue("noop", { ms: 1 });
    const outcome = await runJob(
      await claimed(),
      options({
        traceJob: (_job, about, run) => {
          calls.push(about);
          return run();
        },
      }),
    );
    expect(outcome).toBe("done");
    expect(calls).toEqual([{ jobId: id }]);
  });

  test("fails an unknown type for good, reported and logged (M1 review)", async () => {
    const id = await enqueue("no-such-type", {});
    const errors: unknown[] = [];
    const logs: string[] = [];
    expect(
      await runJob(
        await claimed(),
        options({ onError: (error) => errors.push(error), log: (l) => logs.push(l) }),
      ),
    ).toBe("failed");
    expect(await row(id!)).toMatchObject({
      status: "failed",
      error: "Unknown job type: no-such-type",
    });
    expect(String(errors)).toContain("Unknown job type: no-such-type");
    expect(logs.some((line) => line.includes("Unknown job type"))).toBe(true);
  });

  test("fails an invalid payload for good, reported and logged (M1 review)", async () => {
    const id = await enqueue("noop", { ms: "soon" });
    const errors: unknown[] = [];
    const logs: string[] = [];
    expect(
      await runJob(
        await claimed(),
        options({ onError: (error) => errors.push(error), log: (l) => logs.push(l) }),
      ),
    ).toBe("failed");
    expect((await row(id!)).error).toStartWith("Invalid payload:");
    expect(String(errors)).toContain("Invalid payload:");
    expect(logs.some((line) => line.includes("Invalid payload"))).toBe(true);
  });

  test("a JobError decides about the retry; other errors are retried and reported", async () => {
    const errors: unknown[] = [];
    const thrown: unknown[] = [
      new JobError("This PDF has no readable text", { retryable: false }),
      new JobError("The converter is busy, try again", { retryable: true }),
      new Error("socket hang up"),
    ];
    const registry = createRegistry([
      defineJob({
        type: "throws",
        payload: z.object({ i: z.number() }),
        run: ({ i }) => Promise.reject(thrown[i]),
      }),
    ]);
    const outcomes = [];
    for (const i of [0, 1, 2]) {
      await enqueue("throws", { i });
      outcomes.push(
        await runJob(
          await claimed(),
          options({ registry, onError: (e) => errors.push(e) }),
        ),
      );
    }
    expect(outcomes).toEqual(["failed", "retrying", "retrying"]);
    const rows = await getDb().select().from(schema.job);
    expect(rows.map((r) => r.error).toSorted()).toEqual([
      "The converter is busy, try again",
      "This PDF has no readable text",
      "socket hang up",
    ]);
    // Only the one the handler didn't foresee.
    expect(errors).toEqual([thrown[2]]);
  });

  test("onFailed runs once a job failed for good, not while it is retried", async () => {
    const failures: unknown[] = [];
    const errors: unknown[] = [];
    const failing = new JobError("Gone for good", { retryable: true });
    const registry = createRegistry([
      defineJob({
        type: "watched",
        payload: z.object({}),
        run: () => Promise.reject(failing),
        onFailed: async (_payload, failure) => {
          failures.push(failure);
          throw new Error("the hook itself failed");
        },
      }),
    ]);
    const id = await enqueue("watched", {}, { maxAttempts: 2 });
    const run = () =>
      claimed().then((job) =>
        runJob(job, options({ registry, onError: (e) => errors.push(e) })),
      );
    expect(await run()).toBe("retrying");
    expect(failures).toEqual([]);
    await getDb()
      .update(schema.job)
      .set({ runAfter: sql`now()` })
      .where(eq(schema.job.id, id!));
    // The hook's own failure is reported; the job's outcome stands.
    expect(await run()).toBe("failed");
    expect(failures).toEqual([{ kind: "error", error: failing }]);
    expect(errors).toEqual([new Error("the hook itself failed")]);
  });

  test("a JobError marked for reporting is reported, its outcome as its flags say", async () => {
    const errors: unknown[] = [];
    const thrown = new JobError("The AI service is unavailable", {
      retryable: true,
      report: true,
    });
    const registry = createRegistry([
      defineJob({
        type: "reported",
        payload: z.object({}),
        run: () => Promise.reject(thrown),
      }),
    ]);
    await enqueue("reported", {});
    expect(
      await runJob(
        await claimed(),
        options({ registry, onError: (e) => errors.push(e) }),
      ),
    ).toBe("retrying");
    expect(errors).toEqual([thrown]);
  });

  test("a job whose lease was lost isn't failed for good by the old worker: no onFailed", async () => {
    const failures: unknown[] = [];
    const registry = createRegistry([
      defineJob({
        type: "stolen",
        payload: z.object({}),
        run: async (_payload, { job }) => {
          // Another worker took the job over meanwhile.
          await getDb()
            .update(schema.job)
            .set({ lockedBy: crypto.randomUUID() })
            .where(eq(schema.job.id, job.id));
          throw new JobError("Gone", { retryable: false });
        },
        onFailed: async (_payload, failure) => {
          failures.push(failure);
        },
      }),
    ]);
    await enqueue("stolen", {});
    expect(await runJob(await claimed(), options({ registry }))).toBe("lost");
    expect(failures).toEqual([]);
  });

  test("a timeout aborts the handler and counts as a retryable failure", async () => {
    const registry = createRegistry([
      defineJob({ ...noopJob, type: "slow", timeoutMs: 50 }),
    ]);
    const id = await enqueue("slow", { ms: 10_000 });
    expect(await runJob(await claimed(), options({ registry }))).toBe("retrying");
    expect((await row(id!)).error).toStartWith("Timed out after");
  });

  test("renews the lease while the handler runs", async () => {
    const handler = controlled();
    const registry = createRegistry([handler.definition]);
    const id = await enqueue("controlled", { n: 1 });
    const job = await claim({ leaseMs: 300 });
    let ticks = 0;
    const running = runJob(job!, {
      ...options({ registry, leaseMs: 300 }),
      onTick: () => ticks++,
    });
    await sleep(700);
    // Several renewals of a 300 ms lease: it never ran out.
    expect(ticks).toBeGreaterThanOrEqual(3);
    expect((await row(id!)).lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    handler.finish();
    expect(await running).toBe("done");
  });

  test("a lost lease aborts the handler and leaves the row to its new owner", async () => {
    const handler = controlled();
    const registry = createRegistry([handler.definition]);
    const id = await enqueue("controlled", { n: 1 });
    const job = await claim({ leaseMs: 300 });
    const started = handler.nextStart();
    const running = runJob(job!, options({ registry, leaseMs: 300 }));
    const context = await started;
    // Another worker took it over (a new token), as after a reap.
    const token = crypto.randomUUID();
    await getDb()
      .update(schema.job)
      .set({ lockedBy: token })
      .where(eq(schema.job.id, id!));

    expect(await running).toBe("lost");
    expect(context.signal.aborted).toBe(true);
    expect(await row(id!)).toMatchObject({ status: "running", lockedBy: token });
  });

  test("a shutdown aborts the handler and releases the job, its attempt not counted", async () => {
    const handler = controlled();
    const registry = createRegistry([handler.definition]);
    const shutdown = new AbortController();
    const id = await enqueue("controlled", { n: 1 });
    const started = handler.nextStart();
    const running = runJob(
      await claimed(),
      options({ registry, signal: shutdown.signal }),
    );
    const context = await started;
    shutdown.abort();
    expect(await running).toBe("released");
    expect(context.signal.aborted).toBe(true);
    expect(await row(id!)).toMatchObject({
      status: "queued",
      attempts: 0,
      lockedBy: null,
    });
  });

  test("a handler that ignores the shutdown is abandoned after the grace period", async () => {
    const registry = createRegistry([
      defineJob({
        type: "stubborn",
        payload: z.object({}),
        run: () => sleep(5000),
      }),
    ]);
    const shutdown = new AbortController();
    const id = await enqueue("stubborn", {});
    const running = runJob(
      await claimed(),
      options({ registry, signal: shutdown.signal, shutdownGraceMs: 50 }),
    );
    await sleep(20);
    const stopped = Date.now();
    shutdown.abort();
    expect(await running).toBe("released");
    expect(Date.now() - stopped).toBeLessThan(1000);
    expect((await row(id!)).status).toBe("queued");
  });
  test("a shutdown during the claim releases the job without running it", async () => {
    const handler = controlled();
    const shutdown = new AbortController();
    const id = await enqueue("controlled", { n: 1 });
    const job = await claimed();
    shutdown.abort();
    const registry = createRegistry([handler.definition]);
    expect(await runJob(job, options({ registry, signal: shutdown.signal }))).toBe(
      "released",
    );
    expect(handler.starts).toHaveLength(0);
    expect(await row(id!)).toMatchObject({ status: "queued", attempts: 0 });
  });

  test("a timeout settles the job even if the handler ignores it, and ends the renewals", async () => {
    const registry = createRegistry([stubborn(2000, 50)]);
    const id = await enqueue("stubborn", {});
    const job = await claim({ leaseMs: 60 });
    const abandoned = new Set<Promise<unknown>>();
    let ticks = 0;
    const logs: string[] = [];
    const begun = Date.now();
    const outcome = await runJob(
      job!,
      options({
        registry,
        leaseMs: 60,
        abortGraceMs: 20,
        onTick: () => ticks++,
        log: (line) => logs.push(line),
      }),
      abandoned,
    );
    expect(outcome).toBe("retrying");
    expect(Date.now() - begun).toBeLessThan(1000);
    expect((await row(id!)).error).toStartWith("Timed out after");
    expect(abandoned.size).toBe(1);
    expect(logs.some((line) => line.includes("abandoned"))).toBe(true);
    // No more renewals, so no more signs of life from this job.
    const after = ticks;
    await sleep(200);
    expect(ticks).toBe(after);
  });

  test("a lost lease settles the job even if the handler ignores it, and stops renewing", async () => {
    const registry = createRegistry([stubborn(2000)]);
    const id = await enqueue("stubborn", {});
    const job = await claim({ leaseMs: 60 });
    const logs: string[] = [];
    const running = runJob(
      job!,
      options({
        registry,
        leaseMs: 60,
        abortGraceMs: 20,
        log: (line) => logs.push(line),
      }),
    );
    const token = crypto.randomUUID();
    await getDb()
      .update(schema.job)
      .set({ lockedBy: token })
      .where(eq(schema.job.id, id!));
    const begun = Date.now();
    expect(await running).toBe("lost");
    expect(Date.now() - begun).toBeLessThan(1000);
    await sleep(200);
    expect(logs.filter((line) => line.includes("lost the lease"))).toHaveLength(1);
    expect(await row(id!)).toMatchObject({ status: "running", lockedBy: token });
  });

  test("a handler that obeys a lost lease's abort isn't abandoned (M1 review)", async () => {
    const registry = createRegistry([unwinding(50)]);
    const id = await enqueue("unwinding", {});
    const job = await claim({ leaseMs: 300 });
    const abandoned = new Set<Promise<unknown>>();
    const running = runJob(job!, options({ registry, leaseMs: 300 }), abandoned);
    await sleep(20);
    await getDb()
      .update(schema.job)
      .set({ lockedBy: crypto.randomUUID() })
      .where(eq(schema.job.id, id!));
    expect(await running).toBe("lost");
    expect(abandoned.size).toBe(0);
  });

  test("after a timeout, onFailed waits for the handler to unwind (M1 review)", async () => {
    const events: string[] = [];
    const registry = createRegistry([
      {
        ...unwinding(50, events),
        timeoutMs: 50,
        onFailed: async () => {
          events.push("onFailed");
        },
      },
    ]);
    await enqueue("unwinding", {}, { maxAttempts: 1 });
    const abandoned = new Set<Promise<unknown>>();
    expect(await runJob(await claimed(), options({ registry }), abandoned)).toBe(
      "failed",
    );
    expect(events).toEqual(["unwound", "onFailed"]);
    expect(abandoned.size).toBe(0);
  });

  test("a renewal crossing the job's finish is no lost lease", async () => {
    const registry = createRegistry([defineJob({ ...noopJob, type: "quick" })]);
    const logs: string[] = [];
    for (let i = 0; i < 15; i++) {
      await enqueue("quick", { ms: 25 });
      // Renewals every 10 ms, so some are in flight when the job ends.
      const job = await claim({ leaseMs: 30 });
      expect(
        await runJob(job!, options({ registry, leaseMs: 30, log: (l) => logs.push(l) })),
      ).toBe("done");
    }
    expect(logs.filter((line) => line.includes("lost the lease"))).toEqual([]);
  });
});

describe("runWorker", () => {
  test("a notification wakes it at once", async () => {
    const handler = controlled();
    const shutdown = new AbortController();
    const worker = runWorker(
      options({
        registry: createRegistry([handler.definition]),
        signal: shutdown.signal,
        idleMs: 60_000,
      }),
    );
    try {
      // Let it reach its idle wait first.
      await sleep(100);
      const started = handler.nextStart();
      const begun = Date.now();
      await enqueue("controlled", { n: 1 });
      await started;
      expect(Date.now() - begun).toBeLessThan(1000);
      handler.finish();
    } finally {
      shutdown.abort();
      await worker;
    }
  });

  test("a delayed job runs without a notification", async () => {
    const handler = controlled();
    const shutdown = new AbortController();
    // Due in a moment, inserted without NOTIFY: only the idle timer can find it.
    const [delayed] = await getDb()
      .insert(schema.job)
      .values({
        type: "controlled",
        payload: { n: 1 },
        runAfter: sql`now() + interval '300 milliseconds'`,
      })
      .returning();
    const started = handler.nextStart();
    const worker = runWorker(
      options({
        registry: createRegistry([handler.definition]),
        signal: shutdown.signal,
        idleMs: 100,
      }),
    );
    try {
      const context = await started;
      expect(context.job.id).toBe(delayed!.id);
      handler.finish();
      // The loop records the outcome before it looks for the next job.
      for (let i = 0; i < 50 && (await row(delayed!.id)).status !== "done"; i++) {
        await sleep(20);
      }
      expect((await row(delayed!.id)).status).toBe("done");
    } finally {
      shutdown.abort();
      await worker;
    }
  });

  test("the quick lane runs a quick job while the main lane holds a slow one (exploration F9)", async () => {
    const slow = controlled();
    const quickDone: number[] = [];
    const registry = createRegistry([
      slow.definition,
      defineJob({
        type: "quick",
        payload: z.object({ n: z.number() }),
        async run(payload) {
          quickDone.push(payload.n);
        },
      }),
    ]);
    const shutdown = new AbortController();
    const started = slow.nextStart();
    await enqueue("controlled", { n: 1 });
    const main = runWorker(options({ registry, signal: shutdown.signal, idleMs: 50 }));
    const quick = runWorker(
      options({ registry, signal: shutdown.signal, idleMs: 50, lane: "quick" }),
    );
    try {
      await started;
      const id = await enqueue("quick", { n: 2 }, { quick: true });
      for (let i = 0; i < 50 && (await row(id!)).status !== "done"; i++) await sleep(20);
      expect(quickDone).toEqual([2]);
      // The slow one is still the main lane's.
      expect(slow.starts).toHaveLength(1);
      slow.finish();
    } finally {
      shutdown.abort();
      await Promise.all([main, quick]);
    }
  });

  test("the quick lane leaves expired leases to the main lane", async () => {
    const id = await enqueue("noop", {});
    const stale = await claimed();
    await getDb()
      .update(schema.job)
      .set({ lockedUntil: sql`now() - interval '1 second'` })
      .where(eq(schema.job.id, stale.id));
    const shutdown = new AbortController();
    const worker = runWorker(
      options({ signal: shutdown.signal, idleMs: 50, reapEveryMs: 20, lane: "quick" }),
    );
    try {
      await sleep(200);
      expect((await row(id!)).status).toBe("running");
    } finally {
      shutdown.abort();
      await worker;
    }
  });

  test("reaps leases a stopped worker left behind", async () => {
    const id = await enqueue("noop", {});
    const stale = await claimed();
    await getDb()
      .update(schema.job)
      .set({ lockedUntil: sql`now() - interval '1 second'` })
      .where(eq(schema.job.id, stale.id));
    const shutdown = new AbortController();
    const worker = runWorker(options({ signal: shutdown.signal, idleMs: 50 }));
    try {
      for (let i = 0; i < 50 && (await row(id!)).status !== "done"; i++) {
        await sleep(20);
      }
      expect(await row(id!)).toMatchObject({ status: "done", attempts: 2 });
    } finally {
      shutdown.abort();
      await worker;
    }
  });

  test("a job the reaper fails for good: the type's onFailed hears of it", async () => {
    const failures: unknown[] = [];
    const registry = createRegistry([
      defineJob({
        type: "watched",
        payload: z.object({ n: z.number() }),
        run: async () => {},
        onFailed: async (payload, failure) => {
          failures.push([payload, failure]);
        },
      }),
    ]);
    const id = await enqueue("watched", { n: 7 }, { maxAttempts: 1 });
    const stale = await claimed();
    await getDb()
      .update(schema.job)
      .set({ lockedUntil: sql`now() - interval '1 second'` })
      .where(eq(schema.job.id, stale.id));
    const shutdown = new AbortController();
    const worker = runWorker(options({ registry, signal: shutdown.signal, idleMs: 50 }));
    try {
      for (let i = 0; i < 50 && failures.length === 0; i++) {
        await sleep(20);
      }
      expect((await row(id!)).status).toBe("failed");
      expect(failures).toEqual([[{ n: 7 }, { kind: "lease-expired" }]]);
    } finally {
      shutdown.abort();
      await worker;
    }
  });

  test("runs the sweep at startup and on its interval; a failing one is reported", async () => {
    const sweeps: number[] = [];
    const errors: unknown[] = [];
    const shutdown = new AbortController();
    const worker = runWorker(
      options({
        signal: shutdown.signal,
        idleMs: 20,
        sweepEveryMs: 30,
        sweep: async () => {
          sweeps.push(Date.now());
          if (sweeps.length === 2) throw new Error("sweep failed");
        },
        onError: (error) => errors.push(error),
      }),
    );
    try {
      for (let i = 0; i < 50 && sweeps.length < 3; i++) {
        await sleep(20);
      }
      expect(sweeps.length).toBeGreaterThanOrEqual(3);
      expect(errors).toEqual([new Error("sweep failed")]);
    } finally {
      shutdown.abort();
      await worker;
    }
  });

  test("on shutdown it releases the running job and returns", async () => {
    const handler = controlled();
    const shutdown = new AbortController();
    const id = await enqueue("controlled", { n: 1 });
    const started = handler.nextStart();
    const worker = runWorker(
      options({
        registry: createRegistry([handler.definition]),
        signal: shutdown.signal,
      }),
    );
    await started;
    shutdown.abort();
    await worker;
    expect(await row(id!)).toMatchObject({ status: "queued", attempts: 0 });
    expect(handler.starts).toHaveLength(1);
  });
  test("a database error doesn't end the loop: reported, then tried again", async () => {
    const errors: unknown[] = [];
    const shutdown = new AbortController();
    // claim() fails for real while the table is away.
    await getDb().execute(sql`ALTER TABLE job RENAME TO job_away`);
    let worker: Promise<void> | undefined;
    try {
      worker = runWorker(
        options({
          signal: shutdown.signal,
          idleMs: 50,
          retryBaseMs: 50,
          onError: (error) => errors.push(error),
        }),
      );
      for (let i = 0; i < 100 && errors.length < 3; i++) await sleep(20);
      // The startup reap and claims after it, backing off in between.
      expect(errors.length).toBeGreaterThanOrEqual(3);
    } finally {
      await getDb().execute(sql`ALTER TABLE job_away RENAME TO job`);
    }
    try {
      const id = await enqueue("noop", {});
      for (let i = 0; i < 100 && (await row(id!)).status !== "done"; i++) await sleep(20);
      expect((await row(id!)).status).toBe("done");
    } finally {
      shutdown.abort();
      await worker;
    }
  });

  test("exits when more than two abandoned handlers still run", async () => {
    const shutdown = new AbortController();
    for (let i = 0; i < 3; i++) await enqueue("stubborn", {}, { maxAttempts: 1 });
    const worker = runWorker(
      options({
        registry: createRegistry([stubborn(3000, 30)]),
        signal: shutdown.signal,
        idleMs: 50,
        abortGraceMs: 20,
      }),
    );
    try {
      await expect(worker).rejects.toThrow("3 job handlers still run");
    } finally {
      shutdown.abort();
    }
  });
});
