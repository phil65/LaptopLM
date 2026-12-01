// Background jobs (M1 fills the loop). `bun src/worker/index.ts`, the compose `worker`.
import { setTimeout as sleep } from "node:timers/promises";

const IDLE_MS = 1000;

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
while (!shutdown.signal.aborted) {
  // Rejects with an AbortError on shutdown, which only ends the loop.
  await sleep(IDLE_MS, undefined, { signal: shutdown.signal }).catch(() => {});
}
console.log("worker stopped");
process.exit(0);
