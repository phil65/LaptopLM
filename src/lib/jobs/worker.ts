import "server-only";

import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

import { listen } from "@/lib/db";
import { findLimitError } from "@/lib/usage/errors";
import { jobNotebook, jobOwner } from "@/lib/usage/owner";
import { withUsage } from "@/lib/usage/scope";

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
import {
  DEFAULT_TIMEOUT_MS,
  JobError,
  type JobDefinition,
  type JobFailure,
  type Registry,
} from "./registry";

// The worker loop: claim a job, run its handler, record the outcome; when there's
// nothing to do, wait for a notification or a timer. src/worker/index.ts runs it.

// Delayed jobs (retries after a backoff) and reaped ones send no notification: the timer
// finds them.
export const IDLE_MS = 5000;
export const REAP_EVERY_MS = 30_000;
export const SWEEP_EVERY_MS = 60_000;
// After a shutdown, how long a handler may take to stop before its job is released
// anyway; within compose's stop_grace_period (30 s), with room for the error flush.
export const SHUTDOWN_GRACE_MS = 20_000;
// After a timeout or a lost lease, how long the aborted handler may take to unwind (end a
// subprocess, roll back) before the outcome is written: its last writes come before
// onFailed's, and a handler that obeyed isn't counted as abandoned.
export const ABORT_GRACE_MS = 5000;
// Handlers still running after their job was settled without them (a timeout, a lost
// lease: they ignored their signal). One or two may still stop; more mean something is
// stuck for good, and the worker exits so that Docker restarts it.
export const MAX_ABANDONED = 2;
// After a database error in the loop: 1 s, doubling, up to 30 s, until a pass succeeds.
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
// Cleanup on the way out must not hang on a database that's gone.
const CLEANUP_MS = 2000;

export type WorkerOptions = {
  registry: Registry;
  // "quick": the lane that claims only quick jobs (src/lib/jobs/queue.ts), next to the
  // main one, so a long conversion doesn't hold up pasted text (exploration F9). It leaves
  // the reaping and the sweeps to the main lane.
  lane?: "all" | "quick";
  // Shutdown: ends the loop; the running job's handler is aborted and the job released.
  signal: AbortSignal;
  leaseMs?: number;
  idleMs?: number;
  reapEveryMs?: number;
  // Housekeeping beyond the queue (the ingestion's reconciliation), at startup and every
  // `sweepEveryMs`; one at a time, its errors reported.
  sweep?: () => Promise<unknown>;
  sweepEveryMs?: number;
  shutdownGraceMs?: number;
  abortGraceMs?: number;
  retryBaseMs?: number;
  // Signs of life: every pass of the loop and every renewed lease (the heartbeat file).
  onTick?: () => void;
  // Errors that aren't a job's expected failure: bugs in handlers, the queue's own; with
  // the job they're about, if any (its trace, src/worker/index.ts).
  onError?: (error: unknown, job?: ClaimedJob) => void;
  // Runs each job's handler inside it (src/worker/index.ts: a trace with the handler's
  // model calls as children), told the job's notebook and its owner. Without it, no
  // lookup is made for that.
  traceJob?: <T>(job: ClaimedJob, about: JobTrace, run: () => Promise<T>) => Promise<T>;
  log?: (message: string) => void;
};

export type JobTrace = { jobId: string; notebookId?: string; userId?: string };

// What the trace names: the notebook the payload is about and its owner, once per job. A
// failed lookup leaves them out rather than failing the job.
async function jobTrace(job: ClaimedJob): Promise<JobTrace> {
  const about = await jobNotebook(job.payload).catch((error: unknown) => {
    console.warn("Could not find a job's notebook for its trace", error);
    return null;
  });
  return {
    jobId: job.id,
    ...(about && { notebookId: about.notebookId, userId: about.ownerId }),
  };
}

export type JobOutcome =
  "done" | "retrying" | "failed" | "superseded" | "released" | "lost";

// Settles when the shutdown signal aborts and the running job (if any) is recorded;
// rejects when too many handlers were abandoned (MAX_ABANDONED), or when the database
// can't be reached at startup (the LISTEN): Docker restarts the worker then. Later
// database errors are reported and retried: a database that's briefly away doesn't end
// the worker.
export async function runWorker(options: WorkerOptions): Promise<void> {
  const { signal } = options;
  const idleMs = options.idleMs ?? IDLE_MS;
  const retryBaseMs = options.retryBaseMs ?? RETRY_BASE_MS;
  const wakeup = new Wakeup();
  const abandoned: Abandoned = new Set();
  // Also on every (re)connect of the listening connection: notifications sent while it
  // was down are lost, so the loop looks again.
  const subscription = await listen(
    JOBS_CHANNEL,
    () => wakeup.wake(),
    () => wakeup.wake(),
  );

  // The reap in flight, so the interval never starts a second one and the way out
  // waits for it.
  let reaping: Promise<void> | undefined;
  function reap(): Promise<void> {
    reaping ??= (async () => {
      try {
        const counts = await reapExpired({
          onFailed: async (failed) => {
            const definition = options.registry.get(failed.type);
            const payload = definition?.payload.safeParse(failed.payload);
            if (!definition || !payload?.success) return;
            await failedForGood(
              definition,
              payload.data,
              { kind: "lease-expired" },
              options,
            );
          },
        });
        if (counts.requeued + counts.failed + counts.superseded > 0) {
          options.log?.(`worker: reaped expired leases ${JSON.stringify(counts)}`);
          wakeup.wake();
        }
      } catch (error) {
        options.onError?.(error);
      } finally {
        reaping = undefined;
      }
    })();
    return reaping;
  }
  const housekeeping = options.lane !== "quick";
  const reaper = housekeeping
    ? setInterval(() => void reap(), options.reapEveryMs ?? REAP_EVERY_MS)
    : undefined;

  let sweeping: Promise<void> | undefined;
  function sweep(): Promise<void> {
    const run = options.sweep;
    if (!run) return Promise.resolve();
    sweeping ??= (async () => {
      try {
        await run();
      } catch (error) {
        options.onError?.(error);
      } finally {
        sweeping = undefined;
      }
    })();
    return sweeping;
  }
  const sweeper = housekeeping
    ? setInterval(() => void sweep(), options.sweepEveryMs ?? SWEEP_EVERY_MS)
    : undefined;

  try {
    if (housekeeping) {
      // Jobs a stopped worker left behind.
      await reap();
      // After the reap: jobs it failed for good have had their onFailed.
      await sweep();
    }
    let failures = 0;
    while (!signal.aborted) {
      options.onTick?.();
      // Before the claim: a notification during the claim keeps the next wait short.
      wakeup.reset();
      try {
        // oxlint-disable-next-line no-await-in-loop -- the loop: one job after another
        const job = await claim({
          leaseMs: options.leaseMs,
          quickOnly: options.lane === "quick",
        });
        // oxlint-disable-next-line no-await-in-loop -- the loop: one job after another
        if (job) await runJob(job, options, abandoned);
        // oxlint-disable-next-line no-await-in-loop -- the loop: one wait after another
        else await wakeup.wait(idleMs, signal);
        failures = 0;
      } catch (error) {
        // The claim or a job's outcome couldn't be written. A job left running keeps no
        // renewed lease, so the reaper gives it back.
        options.onError?.(error);
        failures++;
        const delay = Math.min(retryBaseMs * 2 ** (failures - 1), RETRY_MAX_MS);
        options.log?.(`worker: database error, trying again in ${delay} ms`);
        // oxlint-disable-next-line no-await-in-loop -- the backoff between tries
        await sleep(delay, undefined, { signal }).catch(() => {});
      }
      if (abandoned.size > MAX_ABANDONED) {
        throw new Error(
          `${abandoned.size} job handlers still run after their jobs were given up`,
        );
      }
    }
  } finally {
    clearInterval(reaper);
    clearInterval(sweeper);
    await within(reaping, CLEANUP_MS);
    await within(sweeping, CLEANUP_MS);
    await within(
      subscription.unlisten().catch((error: unknown) => options.onError?.(error)),
      CLEANUP_MS,
    );
  }
}

// Handlers abandoned and still running, each removed when it ends after all.
type Abandoned = Set<Promise<unknown>>;

type Result =
  | { ok: true }
  | { ok: false; error: unknown }
  | { ok: false; cut: "timeout" | "lease" | "shutdown" };

// Runs one claimed job and records how it went. The outcome is recorded when the handler
// ends, or without it when its timeout runs out, its lease is lost, or a shutdown's grace
// period ends: a handler that ignores its signal can't hold the job (or the worker).
export async function runJob(
  job: ClaimedJob,
  options: WorkerOptions,
  abandoned: Abandoned = new Set(),
): Promise<JobOutcome> {
  const log = options.log ?? (() => {});
  // The shutdown came while the claim was on its way: give the job straight back.
  if (options.signal.aborted) return releaseJob(job, log);
  const definition = options.registry.get(job.type);
  // A web app and worker that disagree (a deploy half done, a bug): reported, since what
  // the job works on stays pending until the reconciliation fails it.
  const invalid = async (message: string): Promise<JobOutcome> => {
    options.onError?.(new Error(`Job ${job.id}: ${message}`));
    const outcome = await fail(job, message, { retryable: false });
    log(`worker: job ${job.id} ${outcome}: ${message}`);
    return outcome;
  };
  if (!definition) return invalid(`Unknown job type: ${job.type}`);
  const parsed = definition.payload.safeParse(job.payload);
  if (!parsed.success) {
    return invalid(`Invalid payload: ${z.prettifyError(parsed.error)}`);
  }

  const leaseMs = options.leaseMs ?? LEASE_MS;
  const timeoutMs = definition.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const lease = new AbortController();
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([options.signal, lease.signal, timeout]);
  // Aborted as soon as the outcome is decided: ends the renewals and the listeners below.
  const settled = new AbortController();

  // One renewal at a time: a slow database must not pile them up.
  let renewing = false;
  const renew = setInterval(() => {
    if (renewing) return;
    renewing = true;
    heartbeat(job, { leaseMs })
      .then(
        (held) => {
          // A renewal that crossed the job's own outcome: nothing was lost.
          if (settled.signal.aborted) return;
          if (held) return options.onTick?.();
          clearInterval(renew);
          log(`worker: lost the lease of job ${job.id}, stopping it`);
          lease.abort(new Error("The job's lease was lost"));
        },
        // A failed renewal (the database briefly away) isn't a lost lease: the next one
        // tells, and the lease outlasts two missed renewals.
        (error: unknown) => {
          if (!settled.signal.aborted) options.onError?.(error, job);
        },
      )
      .finally(() => {
        renewing = false;
      });
  }, leaseMs / 3);
  // A timed-out job is no sign of life and holds no lease any more.
  timeout.addEventListener("abort", () => clearInterval(renew), {
    once: true,
    signal: settled.signal,
  });

  let running = true;
  // The job's model calls count to its type and to the owner of what it works on (the
  // budget, src/lib/usage), looked up for each call; once that's gone (deleted while the
  // job runs), to the owner it was queued for, never to nobody (security review LIMITS-1).
  const usageScope = {
    feature: job.type,
    userId: job.ownerId,
    owner: () => jobOwner(job.payload),
  };
  const run = async () => definition.run(parsed.data, { signal, job });
  const { traceJob } = options;
  const traced = traceJob
    ? jobTrace(job).then((trace) => {
        // Cut (a timeout, a lost lease, the shutdown) during the lookup: the outcome is
        // decided already, and the handler mustn't start after it (review: tracing #3).
        signal.throwIfAborted();
        return withUsage({ ...usageScope, trace }, () => traceJob(job, trace, run));
      })
    : withUsage(usageScope, run);
  const handler = traced
    .then(
      (): Result => ({ ok: true }),
      (error: unknown): Result => ({ ok: false, error }),
    )
    .finally(() => {
      running = false;
    });

  log(`worker: job ${job.id} (${job.type}), attempt ${job.attempts}`);
  try {
    const result = await Promise.race([
      handler,
      whenAborted(timeout, settled.signal, { ok: false, cut: "timeout" }),
      whenAborted(lease.signal, settled.signal, { ok: false, cut: "lease" }),
      // A handler that ignores the abort must not keep the worker past its grace period.
      afterShutdown(
        options.signal,
        options.shutdownGraceMs ?? SHUTDOWN_GRACE_MS,
        settled.signal,
      ),
    ]);
    clearInterval(renew);
    settled.abort();
    // Cut on the tick its signal aborted: the handler hasn't had a moment to stop yet.
    if ("cut" in result && result.cut !== "shutdown") {
      await within(handler, options.abortGraceMs ?? ABORT_GRACE_MS);
    }

    if (lease.signal.aborted) return "lost";
    if (result.ok) {
      const done = await complete(job);
      log(`worker: job ${job.id} ${done ? "done" : "finished, but its lease was lost"}`);
      return done ? "done" : "lost";
    }
    // Stopped by the shutdown: not the job's failure.
    if (options.signal.aborted) return await releaseJob(job, log);
    if (timeout.aborted) {
      const outcome = await fail(
        job,
        `Timed out after ${Math.round(timeoutMs / 1000)} s`,
        { retryable: true },
      );
      if (outcome === "failed") {
        await failedForGood(definition, parsed.data, { kind: "timeout" }, options);
      }
      return outcome;
    }
    const error = budgetFailure("error" in result ? result.error : undefined);
    let outcome: JobOutcome;
    if (error instanceof JobError) {
      if (error.report) options.onError?.(error, job);
      outcome = await fail(job, error.message, { retryable: error.retryable });
      log(`worker: job ${job.id} ${outcome}: ${error.message}`);
    } else {
      // Not a failure the handler foresaw: a bug or a transient error, worth a report.
      options.onError?.(error, job);
      const message = error instanceof Error ? error.message : String(error);
      outcome = await fail(job, message, { retryable: true });
      log(`worker: job ${job.id} ${outcome}: ${message}`);
    }
    if (outcome === "failed") {
      await failedForGood(definition, parsed.data, { kind: "error", error }, options);
    }
    return outcome;
  } finally {
    clearInterval(renew);
    settled.abort();
    // Checked after the outcome is written: a handler that obeyed its signal has ended
    // by now.
    if (running) {
      log(`worker: the handler of job ${job.id} still runs; abandoned`);
      abandoned.add(handler);
      void handler.finally(() => abandoned.delete(handler));
    }
  }
}

// Over the daily budget (or the owner's share), wherever the handler let it through: a
// failure for the user to read, not retried (the next attempt would be refused alike).
function budgetFailure(error: unknown): unknown {
  if (error instanceof JobError) return error;
  const limit = findLimitError(error);
  return limit ? new JobError(limit.message, { retryable: false, cause: error }) : error;
}

// The type's onFailed, once the queue has recorded the failure. Its own failure is
// reported and goes no further: the job's outcome stands.
async function failedForGood(
  definition: JobDefinition,
  payload: unknown,
  failure: JobFailure,
  options: Pick<WorkerOptions, "onError">,
): Promise<void> {
  try {
    await definition.onFailed?.(payload, failure);
  } catch (error) {
    options.onError?.(error);
  }
}

async function releaseJob(
  job: ClaimedJob,
  log: (message: string) => void,
): Promise<JobOutcome> {
  const outcome = await release(job);
  log(`worker: job ${job.id} released (${outcome})`);
  return outcome === "queued" ? "released" : outcome;
}

// Resolves with `value` once `signal` aborts; never once `settled` is.
function whenAborted<T>(signal: AbortSignal, settled: AbortSignal, value: T): Promise<T> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(value);
    signal.addEventListener("abort", () => resolve(value), {
      once: true,
      signal: settled,
    });
  });
}

// Resolves `grace` ms after `shutdown` aborts; never before, and never once `settled`.
function afterShutdown(
  shutdown: AbortSignal,
  grace: number,
  settled: AbortSignal,
): Promise<Result> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      timer = setTimeout(() => resolve({ ok: false, cut: "shutdown" }), grace);
    };
    if (shutdown.aborted) start();
    else shutdown.addEventListener("abort", start, { once: true, signal: settled });
    settled.addEventListener("abort", () => clearTimeout(timer), { once: true });
  });
}

// Waits for `promise` (if any), at most `ms`.
async function within(promise: Promise<unknown> | undefined, ms: number): Promise<void> {
  if (!promise) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise,
    new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))),
  ]);
  clearTimeout(timer);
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
