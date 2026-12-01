// Background jobs (M1 fills the loop). `bun src/worker/index.ts`, the compose `worker`.
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { observabilityEnv } from "@/lib/env";
import { sentryOptions } from "@/lib/observability";

const IDLE_MS = 1000;
// Touched on every pass of the loop; compose's healthcheck fails when it's older than
// 30 s, so a worker that hangs or never gets going isn't healthy (and `up --wait`, the
// deploy, fails). A job that runs longer than that has to touch it too (M1).
const HEARTBEAT = "/tmp/worker-heartbeat";
// Time to send the queued events on the way out, within compose's stop_grace_period (10 s).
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

// Aborted on SIGTERM (compose stop) and SIGINT (Ctrl-C): it ends the current sleep at
// once, and later jobs get it to stop their work.
const shutdown = new AbortController();

function stop(signal: NodeJS.Signals): void {
  console.log(`worker: ${signal}, stopping`);
  shutdown.abort();
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

console.log("worker up");
let exitCode = 0;
try {
  while (!shutdown.signal.aborted) {
    // oxlint-disable-next-line no-await-in-loop -- once per pass, before the wait
    await writeFile(HEARTBEAT, String(Date.now()));
    // Rejects with an AbortError on shutdown, which only ends the loop.
    // oxlint-disable-next-line no-await-in-loop -- the poll loop: one wait after another
    await sleep(IDLE_MS, undefined, { signal: shutdown.signal }).catch(() => {});
  }
} catch (error) {
  // Reported here, not as an uncaught exception: the flush below must still run.
  console.error("worker: crashed", error);
  Sentry?.captureException(error);
  exitCode = 1;
}
console.log("worker stopped");
await Sentry?.close(FLUSH_MS);
process.exit(exitCode);
