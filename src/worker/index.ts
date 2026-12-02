// Background jobs: `bun worker`, the compose `worker`. The loop is src/lib/jobs/worker.ts.
import { writeFile } from "node:fs/promises";

import { audioJob } from "@/lib/audio/job";
import { observabilityEnv } from "@/lib/env";
import { ingestJob } from "@/lib/ingest/job";
import { reconcileIngestion } from "@/lib/ingest/reconcile";
import { notebookSummaryJob } from "@/lib/ingest/notebook-summary";
import { pruneDone } from "@/lib/jobs/queue";
import { createRegistry, noopJob } from "@/lib/jobs/registry";
import { runWorker } from "@/lib/jobs/worker";
import { presentationJob } from "@/lib/presentation/job";
import { mindMapJob } from "@/lib/studio/mind-map-job";
import { dataTableJob } from "@/lib/studio-outputs/data-table";
import { flashcardsJob } from "@/lib/studio-outputs/flashcards";
import { infographicJob } from "@/lib/studio-outputs/infographic";
import { placeholderStudioJobs } from "@/lib/studio-outputs/placeholder-job";
import { quizJob } from "@/lib/studio-outputs/quiz";
import { reconcileStudioOutputs } from "@/lib/studio-outputs/reconcile";
import { sentryOptions } from "@/lib/observability";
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
const reporting = sentryOptions(observabilityEnv());
const Sentry = reporting ? await import("@sentry/bun") : undefined;
Sentry?.init({
  ...reporting,
  integrations: [Sentry.onUnhandledRejectionIntegration({ mode: "strict" })],
});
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
const toucher = setInterval(touch, TOUCH_EVERY_MS);

console.log("worker up");
let exitCode = 0;
try {
  await runWorker({
    registry: jobs,
    signal: shutdown.signal,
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
      if (pruned > 0) console.log(`worker: deleted ${pruned} done jobs`);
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
    onError(error) {
      console.error("worker:", error);
      Sentry?.captureException(error);
    },
    log: console.log,
  });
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
