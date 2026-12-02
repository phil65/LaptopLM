import "server-only";

import { z } from "zod";

import type { schema } from "@/lib/db";
import {
  defineJob,
  JobError,
  type JobDefinition,
  type JobFailure,
} from "@/lib/jobs/registry";
import * as defaultStorage from "@/lib/storage";
import type { Storage } from "@/lib/storage";

import type { StudioOutputType } from "./options";
import {
  failOutput,
  finishOutput,
  removeFiles,
  setProgress,
  startOutput,
  studioJobType,
  type FinishedOutput,
} from "./queries";

// The job every studio output type runs on (task 5.1): load the output, mark it running,
// let the type's `run` make it, then finish it with what `run` returned. Failed for good
// (no attempts left, not retryable, timed out, its worker gone): the output shows why.
// Files are stored through `store`, so that whatever doesn't end up in the finished row
// (a failed or aborted attempt, an output deleted meanwhile, a file `run` didn't list)
// is removed again.

export const MESSAGES = {
  timeout: "This took too long. Try again.",
  interrupted: "This was interrupted. Try again.",
  unexpected: "Something went wrong while making this. Try again.",
} as const;

// Most outputs take a minute or two; a video renders slides and speech, then ffmpeg.
export const STUDIO_TIMEOUT_MS = 15 * 60_000;

export type StudioRunContext = {
  // Aborted on shutdown, a lost lease, the timeout, or when the output was deleted (seen
  // at a progress step). Pass it to every model call and subprocess.
  signal: AbortSignal;
  // Where the job is ("Writing script", 2 of 4). Throws (and aborts `signal`) when the
  // output is gone or settled: there's nothing left to make it for.
  progress(step: string, counts?: { done: number; total: number }): Promise<void>;
  // Stores a file for the output; list what it returns in the result's `files`.
  store(
    data: Blob | Uint8Array | ReadableStream<Uint8Array>,
    file: Pick<schema.StudioOutputFile, "role" | "contentType" | "index">,
  ): Promise<schema.StudioOutputFile>;
};

export type StudioRun = (
  output: schema.StudioOutput,
  context: StudioRunContext,
) => Promise<FinishedOutput>;

export type StudioJobOptions = {
  timeoutMs?: number;
  storage?: Storage;
};

/** What the user sees when an output's job failed for good. */
export function failureMessage(failure: JobFailure): string {
  switch (failure.kind) {
    case "timeout":
      return MESSAGES.timeout;
    case "lease-expired":
      return MESSAGES.interrupted;
    case "error":
      return failure.error instanceof JobError
        ? failure.error.message
        : MESSAGES.unexpected;
  }
}

// Thrown by `progress` when the output is gone: the handler ends quietly then.
class OutputGone extends Error {
  constructor() {
    super("The studio output is gone or settled");
    this.name = "OutputGone";
  }
}

const payload = z.object({ outputId: z.uuid() });

/**
 * The job type `studio-<type>` (studioJobType) for the worker's registry: `run` makes the
 * output from its row and returns its content and files. Throw a JobError for a failure
 * the user should read (retryable or not); anything else is retried, then shown as
 * MESSAGES.unexpected.
 */
export function defineStudioJob(
  type: StudioOutputType,
  run: StudioRun,
  options: StudioJobOptions = {},
): JobDefinition<typeof payload> {
  const storage = options.storage ?? defaultStorage;
  return defineJob({
    type: studioJobType(type),
    payload,
    timeoutMs: options.timeoutMs ?? STUDIO_TIMEOUT_MS,

    async run({ outputId }, { signal: jobSignal }) {
      const output = await startOutput(outputId);
      // Deleted, or settled by an earlier run (or the sweep): nothing to do.
      if (!output) return;
      if (output.type !== type) {
        throw new JobError(MESSAGES.unexpected, { retryable: false, report: true });
      }

      const gone = new AbortController();
      const signal = AbortSignal.any([jobSignal, gone.signal]);
      const stored: string[] = [];
      let kept = new Set<string>();
      // Set once the run is over: a store still writing then removes its own file.
      let cleaning = false;
      const context: StudioRunContext = {
        signal,
        async progress(step, counts) {
          signal.throwIfAborted();
          if (!(await setProgress(outputId, { step, ...counts }))) {
            gone.abort(new OutputGone());
            throw new OutputGone();
          }
        },
        async store(data, file) {
          signal.throwIfAborted();
          const { key, size } = await storage.put(data, {
            contentType: file.contentType,
          });
          // Written after the run ended (a sibling of this store failed it): the cleanup
          // below has passed, so this file goes now.
          if (cleaning) {
            await removeFiles(storage, [key]);
            throw new Error("The studio job ended while a file was being stored");
          }
          stored.push(key);
          return { ...file, key, size };
        },
      };

      try {
        const result = await run(output, context);
        // A lost lease or a shutdown while it ran: another run writes instead.
        jobSignal.throwIfAborted();
        if (gone.signal.aborted) return;
        const files = result.files ?? [];
        const unknown = files.find((file) => !stored.includes(file.key));
        if (unknown) {
          throw new Error(`A studio ${type} job listed a file it didn't store`);
        }
        if (await finishOutput(outputId, { ...result, files })) {
          kept = new Set(files.map((file) => file.key));
        }
      } catch (error) {
        // Deleted while it ran (and not stopped for another reason): done, quietly.
        if (gone.signal.aborted && !jobSignal.aborted) return;
        throw error;
      } finally {
        cleaning = true;
        await removeFiles(
          storage,
          stored.filter((key) => !kept.has(key)),
        );
      }
    },

    async onFailed({ outputId }, failure) {
      await failOutput(outputId, failureMessage(failure));
    },
  });
}
