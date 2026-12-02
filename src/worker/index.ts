// Background jobs: `bun worker`, the compose `worker`. The loop is src/lib/jobs/worker.ts.
import { rm, writeFile } from "node:fs/promises";

import type { Scope, Span } from "@sentry/bun";

import { audioJob } from "@/lib/audio/job";
import { observabilityEnv } from "@/lib/env";
import { ingestJob } from "@/lib/ingest/job";
import { reconcileIngestion } from "@/lib/ingest/reconcile";
import { notebookSummaryJob } from "@/lib/ingest/notebook-summary";
import { pruneDone, type ClaimedJob } from "@/lib/jobs/queue";
import { createRegistry, noopJob } from "@/lib/jobs/registry";
import { runWorker, type WorkerOptions } from "@/lib/jobs/worker";
import { presentationJob } from "@/lib/presentation/job";
import { mindMapJob } from "@/lib/studio/mind-map-job";
import { dataTableJob } from "@/lib/studio-outputs/data-table";
import { flashcardsJob } from "@/lib/studio-outputs/flashcards";
import { infographicJob } from "@/lib/studio-outputs/infographic";
import { placeholderStudioJobs } from "@/lib/studio-outputs/placeholder-job";
import { quizJob } from "@/lib/studio-outputs/quiz";
import { reconcileStudioOutputs } from "@/lib/studio-outputs/reconcile";
import {
  aiIntegrationOptions,
  sentryOptions,
  tracesModelCalls,
} from "@/lib/observability";
import { videoJob } from "@/lib/video/job";

// Each studio output type's job goes into this list; the types without one yet get a
// placeholder (src/lib/studio-outputs/placeholder-job.ts).
const defined = [
  noopJob,
  ingestJob,
  notebookSummaryJob,
  quizJob,
  flashcardsJob,
  audioJob(),
  mindMapJob,
  infographicJob(),
  presentationJob,
  videoJob(),
  dataTableJob,
];
const jobs = createRegistry([...defined, ...placeholderStudioJobs(defined)]);

// compose's healthcheck fails when it's older than 30 s, so a worker that hangs or never
// gets going isn't healthy (and `up --wait`, the deploy, fails).
const HEARTBEAT = "/tmp/worker-heartbeat";
// Touched on a timer, not by the loop, so that a long job (a 5 minute PDF conversion)
// doesn't make the worker unhealthy; but only while the loop shows signs of life: a pass
// (at least every 5 s when idle) or a renewed lease (every 10 s during a job). A loop
// stuck anywhere else stops the touching.
const TOUCH_EVERY_MS = 10_000;
const ALIVE_MS = 25_000;
// Time to send the queued events on the way out, within compose's stop_grace_period
// (30 s), after the running job's release (src/lib/jobs/worker.ts, SHUTDOWN_GRACE_MS).
const FLUSH_MS = 2000;

// Errors to Rustrak when SENTRY_DSN is set; without it the SDK isn't loaded. Uncaught
// exceptions are reported, flushed, and end the process (the SDK's default). Unhandled
// rejections too, in "strict" mode: the default "warn" would report them and keep a
// broken worker running, where a crash lets Docker restart it.
//
// Traces too: each job is a transaction (traceJob below) with its model calls' spans
// (Sentry's Vercel AI integration, the options per call in src/lib/ai/telemetry.ts).
const observability = observabilityEnv();
const reporting = sentryOptions(observability);
const Sentry = reporting ? await import("@sentry/bun") : undefined;
Sentry?.init({
  ...reporting,
  integrations: [
    Sentry.onUnhandledRejectionIntegration({ mode: "strict" }),
    Sentry.vercelAIIntegration(aiIntegrationOptions(observability)),
  ],
});

// One trace per job: a studio output, a source's ingestion, a notebook summary. Its own
// isolation scope, so the user doesn't carry over to the next job. Kept for the job's
// errors, which runJob reports after the span ended (onError below).
type Traced = { scope: Scope; span: Span };
const tracedJobs = new WeakMap<ClaimedJob, Traced>();
const traceJob: WorkerOptions["traceJob"] =
  Sentry && tracesModelCalls(observability)
    ? (job, about, run) =>
        Sentry.withIsolationScope((scope) => {
          if (about.userId) Sentry.setUser({ id: about.userId });
          return Sentry.startSpan(
            {
              name: job.type,
              op: "queue.process",
              forceTransaction: true,
              attributes: {
                "messaging.system": "laptoplm",
                "messaging.destination.name": job.type,
                "messaging.message.id": job.id,
                "messaging.message.retry.count": job.attempts - 1,
                ...(about.notebookId && { "laptoplm.notebook_id": about.notebookId }),
              },
            },
            (span) => {
              tracedJobs.set(job, { scope, span });
              return run();
            },
          );
        })
    : undefined;

// A job's error in its trace and with its user; others as they come.
function report(error: unknown, job?: ClaimedJob): void {
  if (!Sentry) return;
  const traced = job && tracedJobs.get(job);
  if (!traced) {
    Sentry.captureException(error);
    return;
  }
  Sentry.withIsolationScope(traced.scope, () =>
    Sentry.withActiveSpan(traced.span, () => Sentry.captureException(error)),
  );
}
// Without the SDK, the same crash. Needed: Bun (1.4.5) keeps a process alive after an
// uncaught exception or unhandled rejection while its entry module is in a top-level
// await, as this one always is.
function crash(error: unknown): never {
  console.error("worker: crashed", error);
  process.exit(1);
}
if (!Sentry) {
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
}

// Aborted on SIGTERM (compose stop) and SIGINT (Ctrl-C): it ends an idle wait at once,
// and aborts the running job's handler, whose job is then released.
const shutdown = new AbortController();

function stop(signal: NodeJS.Signals): void {
  console.log(`worker: ${signal}, stopping`);
  shutdown.abort();
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

let lastSign = 0;
function touch(): void {
  if (Date.now() - lastSign > ALIVE_MS) return;
  writeFile(HEARTBEAT, String(Date.now())).catch((error: unknown) => {
    console.error("worker: can't write the heartbeat file", error);
  });
}
// A restarted container keeps its /tmp: the last run's heartbeat would look 90 s stale
// to the healthcheck, which kills the worker then (compose.yml). Gone, it's only
// "not healthy yet" until the loop's first sign.
await rm(HEARTBEAT, { force: true });
const toucher = setInterval(touch, TOUCH_EVERY_MS);

console.log("worker up");
let exitCode = 0;
// Two lanes: the main one takes any job, the quick one only jobs that take seconds
// (pasted text, pages, notes, summaries), so those don't wait minutes behind a long PDF's
// conversion (exploration F9). One lane failing ends the other: the process exits and
// Docker restarts it.
const lanes = new AbortController();
const signal = AbortSignal.any([shutdown.signal, lanes.signal]);
function lane(run: Promise<void>): Promise<void> {
  return run.catch((error: unknown) => {
    lanes.abort();
    throw error;
  });
}
const onError: WorkerOptions["onError"] = (error, job) => {
  console.error("worker:", error);
  report(error, job);
};

try {
  const quick = lane(
    runWorker({
      registry: jobs,
      lane: "quick",
      signal,
      onError,
      traceJob,
      log: console.log,
    }),
  );
  const main = lane(
    runWorker({
      registry: jobs,
      signal,
      // Sources, notebook summaries and studio outputs no job will settle any more (a crash
      // between a job's failure and its onFailed, a job type this worker doesn't know), each
      // on its own (one that fails doesn't keep the other from running); then a batch of
      // done jobs past their retention.
      async sweep() {
        const [ingestion, studio] = await Promise.allSettled([
          reconcileIngestion(),
          reconcileStudioOutputs(),
        ]);
        const counts = {
          ...(ingestion.status === "fulfilled" && ingestion.value),
          outputs: studio.status === "fulfilled" ? studio.value : 0,
        };
        if ((counts.sources ?? 0) + (counts.summaries ?? 0) + counts.outputs > 0) {
          console.log(`worker: reconciled ${JSON.stringify(counts)}`);
        }
        const pruned = await pruneDone();
        if (pruned > 0) console.log(`worker: deleted ${pruned} old jobs`);
        const errors = [ingestion, studio].flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        if (errors.length > 0)
          throw errors.length === 1
            ? errors[0]
            : new AggregateError(errors, "Sweeps failed");
      },
      onTick() {
        // The first sign touches at once: healthy as soon as the loop runs.
        const first = lastSign === 0;
        lastSign = Date.now();
        if (first) touch();
      },
      onError,
      traceJob,
      log: console.log,
    }),
  );
  // Both settled: the other lane has released its job before the process ends.
  const settled = await Promise.allSettled([main, quick]);
  const failed = settled.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
} catch (error) {
  // Reported here, not as an uncaught exception: the flush below must still run.
  console.error("worker: crashed", error);
  Sentry?.captureException(error);
  exitCode = 1;
}
clearInterval(toucher);
console.log("worker stopped");
await Sentry?.close(FLUSH_MS);
process.exit(exitCode);
