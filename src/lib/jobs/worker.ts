import "server-only";

import { z } from "zod";

import { listen } from "@/lib/db";

import {
  claim,
  complete,
  fail,
  heartbeat,
  JOBS_CHANNEL,
  LEASE_MS,
  reapExpired,
  release,
  type ClaimedJob,
} from "./queue";
import { DEFAULT_TIMEOUT_MS, JobError, type Registry } from "./registry";

// The worker loop: claim a job, run its handler, record the outcome; when there's
// nothing to do, wait for a notification or a timer. src/worker/index.ts runs it.

// Delayed jobs (retries after a backoff) and reaped ones send no notification: the timer
// finds them.
export const IDLE_MS = 5000;
export const REAP_EVERY_MS = 30_000;
// After a shutdown, how long a handler may take to stop before its job is released
// anyway; within compose's stop_grace_period (30 s), with room for the error flush.
export const SHUTDOWN_GRACE_MS = 20_000;

export type WorkerOptions = {
  registry: Registry;
  // Shutdown: ends the loop; the running job's handler is aborted and the job released.
  signal: AbortSignal;
  leaseMs?: number;
  idleMs?: number;
  reapEveryMs?: number;
  shutdownGraceMs?: number;
  // Signs of life: every pass of the loop and every renewed lease (the heartbeat file).
  onTick?: () => void;
  // Errors that aren't a job's expected failure: bugs in handlers, the queue's own.
  onError?: (error: unknown) => void;
  log?: (message: string) => void;
};

export type JobOutcome =
  "done" | "retrying" | "failed" | "superseded" | "released" | "lost";

export async function runWorker(options: WorkerOptions): Promise<void> {
  const { signal } = options;
  const idleMs = options.idleMs ?? IDLE_MS;
  const wakeup = new Wakeup();
  // Also on every (re)connect of the listening connection: notifications sent while it
  // was down are lost, so the loop looks again.
  const subscription = await listen(
    JOBS_CHANNEL,
    () => wakeup.wake(),
    () => wakeup.wake(),
  );

  let reaping = false;
  async function reap(): Promise<void> {
    if (reaping) return;
    reaping = true;
    try {
      const counts = await reapExpired();
      if (counts.requeued + counts.failed + counts.superseded > 0) {
        options.log?.(`worker: reaped expired leases ${JSON.stringify(counts)}`);
        wakeup.wake();
      }
    } catch (error) {
      options.onError?.(error);
    } finally {
      reaping = false;
    }
  }
  const reaper = setInterval(() => void reap(), options.reapEveryMs ?? REAP_EVERY_MS);

  try {
    // Jobs a stopped worker left behind.
    await reap();
    while (!signal.aborted) {
      options.onTick?.();
      // Before the claim: a notification during the claim keeps the next wait short.
      wakeup.reset();
      // oxlint-disable-next-line no-await-in-loop -- the loop: one job after another
      const job = await claim({ leaseMs: options.leaseMs });
      if (job) {
        // oxlint-disable-next-line no-await-in-loop -- the loop: one job after another
        await runJob(job, options);
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- the loop: one wait after another
      await wakeup.wait(idleMs, signal);
    }
  } finally {
    clearInterval(reaper);
    await subscription.unlisten();
  }
}

// Runs one claimed job and records how it went.
export async function runJob(
  job: ClaimedJob,
  options: WorkerOptions,
): Promise<JobOutcome> {
  const log = options.log ?? (() => {});
  const definition = options.registry.get(job.type);
  if (!definition) {
    return fail(job, `Unknown job type: ${job.type}`, { retryable: false });
  }
  const parsed = definition.payload.safeParse(job.payload);
  if (!parsed.success) {
    return fail(job, `Invalid payload: ${z.prettifyError(parsed.error)}`, {
      retryable: false,
    });
  }

  const leaseMs = options.leaseMs ?? LEASE_MS;
  const timeoutMs = definition.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const lease = new AbortController();
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([options.signal, lease.signal, timeout]);
  // Ends the timers and listeners below once the job is settled.
  const settled = new AbortController();

  const renew = setInterval(() => {
    heartbeat(job, { leaseMs }).then(
      (held) => {
        // A renewal that crossed the job's own finish: nothing was lost.
        if (settled.signal.aborted) return;
        if (held) return options.onTick?.();
        log(`worker: lost the lease of job ${job.id}, stopping it`);
        lease.abort(new Error("The job's lease was lost"));
      },
      // A failed renewal (the database briefly away) isn't a lost lease: the next one
      // tells, and the lease outlasts two missed renewals.
      (error: unknown) => options.onError?.(error),
    );
  }, leaseMs / 3);

  log(`worker: job ${job.id} (${job.type}), attempt ${job.attempts}`);
  try {
    const result = await Promise.race([
      // Async, so a handler that throws before its first await counts like a rejection.
      (async () => definition.run(parsed.data, { signal, job }))().then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      // A handler that ignores the abort must not keep the worker past its grace period.
      abandonAfterShutdown(
        options.signal,
        options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS,
        settled.signal,
      ),
    ]);
    clearInterval(renew);

    if (lease.signal.aborted) return "lost";
    if (result.ok) {
      const done = await complete(job);
      log(`worker: job ${job.id} ${done ? "done" : "finished, but its lease was lost"}`);
      return done ? "done" : "lost";
    }
    // Stopped by the shutdown (or abandoned after it): not the job's failure.
    if ("abandoned" in result || options.signal.aborted) {
      const outcome = await release(job);
      log(`worker: job ${job.id} released (${outcome})`);
      return outcome === "queued" ? "released" : outcome;
    }
    const { error } = result;
    if (timeout.aborted) {
      return await fail(job, `Timed out after ${Math.round(timeoutMs / 1000)} s`, {
        retryable: true,
      });
    }
    if (error instanceof JobError) {
      const outcome = await fail(job, error.message, { retryable: error.retryable });
      log(`worker: job ${job.id} ${outcome}: ${error.message}`);
      return outcome;
    }
    // Not a failure the handler foresaw: a bug or a transient error, worth a report.
    options.onError?.(error);
    const message = error instanceof Error ? error.message : String(error);
    const outcome = await fail(job, message, { retryable: true });
    log(`worker: job ${job.id} ${outcome}: ${message}`);
    return outcome;
  } finally {
    clearInterval(renew);
    settled.abort();
  }
}

// Resolves `grace` ms after `shutdown` aborts; never before, and never once `settled`.
function abandonAfterShutdown(
  shutdown: AbortSignal,
  grace: number,
  settled: AbortSignal,
): Promise<{ ok: false; abandoned: true }> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      timer = setTimeout(() => resolve({ ok: false, abandoned: true }), grace);
    };
    if (shutdown.aborted) start();
    else shutdown.addEventListener("abort", start, { once: true, signal: settled });
    settled.addEventListener("abort", () => clearTimeout(timer), { once: true });
  });
}

// One idle wait at a time: `wake` (a notification) ends it, or makes the next one return
// at once if it came in between, while the loop was claiming.
class Wakeup {
  #pending = false;
  #resolve: (() => void) | undefined;

  wake(): void {
    this.#pending = true;
    this.#resolve?.();
  }

  reset(): void {
    this.#pending = false;
  }

  wait(ms: number, signal: AbortSignal): Promise<void> {
    if (this.#pending || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        this.#resolve = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
      this.#resolve = done;
    });
  }
}
