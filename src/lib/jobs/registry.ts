import "server-only";

import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

import type { ClaimedJob } from "./queue";

// The job types the worker runs, each with the schema its payload must match: payloads
// are JSON in the database, so they are validated when a job runs, not trusted.

export type JobContext = {
  // Aborted on shutdown, when the lease is lost, or after the type's timeout. A handler
  // passes it to whatever it waits on and stops soon after.
  signal: AbortSignal;
  job: ClaimedJob;
};

export type JobDefinition<Schema extends z.ZodType = z.ZodType> = {
  type: string;
  payload: Schema;
  // How long one attempt may run before it's aborted and counts as a (retryable) failure.
  // A hung handler would otherwise renew its lease forever.
  timeoutMs?: number;
  run(payload: z.output<Schema>, context: JobContext): Promise<void>;
  // After the job failed for good (no attempts left, or not retryable), when the queue has
  // recorded it: for what the job works on, which would otherwise stay "processing" (a
  // source shows the error). Also when the worker running the last attempt died and the
  // reaper fails the job. Errors are reported, never retried.
  onFailed?(payload: z.output<Schema>, failure: JobFailure): Promise<void>;
};

// Why a job failed for good: its handler threw (a JobError's message is for the user),
// it ran out of time, or the worker running its last attempt stopped responding.
export type JobFailure =
  { kind: "error"; error: unknown } | { kind: "timeout" } | { kind: "lease-expired" };

export const DEFAULT_TIMEOUT_MS = 10 * 60_000;

// What a handler throws to say how it failed: `message` is shown to the user (the job's
// and usually the source's error), `retryable` false fails the job at once. Any other
// error counts as transient and is retried. `report`: a failure that isn't the input's
// fault but ours or a service's (a model provider refusing our key): the worker reports
// it like an unforeseen error, so that someone looks.
export class JobError extends Error {
  readonly retryable: boolean;
  readonly report: boolean;

  constructor(
    message: string,
    options: { retryable: boolean; report?: boolean; cause?: unknown },
  ) {
    super(message, { cause: options.cause });
    this.name = "JobError";
    this.retryable = options.retryable;
    this.report = options.report ?? false;
  }
}

// Keeps each handler's payload type tied to its schema.
export function defineJob<Schema extends z.ZodType>(
  definition: JobDefinition<Schema>,
): JobDefinition<Schema> {
  return definition;
}

export type Registry = ReadonlyMap<string, JobDefinition>;

export function createRegistry(definitions: JobDefinition[]): Registry {
  const registry = new Map<string, JobDefinition>();
  for (const definition of definitions) {
    if (registry.has(definition.type)) {
      throw new Error(`Job type ${definition.type} is defined twice`);
    }
    registry.set(definition.type, definition);
  }
  return registry;
}

// Waits, then succeeds: for trying the queue and the worker by hand (a long one shows a
// shutdown releasing it) and for tests. Harmless in production: only code enqueues jobs.
export const noopJob = defineJob({
  type: "noop",
  payload: z.object({
    ms: z
      .number()
      .int()
      .min(0)
      .max(10 * 60_000)
      .default(0),
  }),
  async run({ ms }, { signal }) {
    await sleep(ms, undefined, { signal });
  },
});

// The worker's registry is built in src/worker/index.ts: the job types import this module,
// so a list of them here would be an import cycle.
