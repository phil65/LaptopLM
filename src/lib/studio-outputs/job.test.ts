import { afterAll, describe, expect, test } from "bun:test";

import { sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

import {
  claimOutputJob,
  jobsOf,
  outputRow,
  setup,
  storageRoots,
  stored,
} from "../../../test/studio-outputs";

import { getDb, schema } from "@/lib/db";
import { payloadField } from "@/lib/jobs/queue";
import { createRegistry, JobError, type JobDefinition } from "@/lib/jobs/registry";
import { runJob } from "@/lib/jobs/worker";
import type { Storage } from "@/lib/storage";

import { defineStudioJob, MESSAGES, type StudioRun } from "./job";
import { createStudioOutput, deleteStudioOutput, failOutput } from "./queries";
import { reconcileStudioOutputs } from "./reconcile";

// The runner with a test-only `run` (no real output type is registered yet): the quiz's
// job type, since only an output's own type runs it.

const roots = storageRoots();
afterAll(roots.cleanUp);

const MP3 = new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function queued() {
  const { user, notebook } = await setup();
  const output = await createStudioOutput(user.id, notebook.id, {
    type: "quiz",
    options: {},
  });
  return { user, notebook, output };
}

async function runOnce(
  outputId: string,
  definition: JobDefinition,
  options: { signal?: AbortSignal; errors?: unknown[] } = {},
) {
  const job = await claimOutputJob(outputId);
  return runJob(job, {
    registry: createRegistry([definition]),
    signal: options.signal ?? new AbortController().signal,
    onError: (error) => options.errors?.push(error),
    abortGraceMs: 500,
  });
}

// Makes the output's queued job due now (a retry waits out a backoff).
async function dueNow(outputId: string) {
  await getDb()
    .update(schema.job)
    .set({ runAfter: sql`now()` })
    .where(sql`${payloadField("outputId")} = ${outputId}`);
}

describe("defineStudioJob", () => {
  test("the type's job: progress while running, then ready with the listed files", async () => {
    const { root, storage } = roots.fresh();
    const { output } = await queued();
    const seen: (schema.StudioOutput | undefined)[] = [];
    const run: StudioRun = async (row, { progress, store }) => {
      expect(row).toMatchObject({ id: output.id, status: "running", type: "quiz" });
      await progress("Writing questions", { done: 1, total: 2 });
      seen.push(await outputRow(output.id));
      const audio = await store(MP3, { role: "mp3", contentType: "audio/mpeg" });
      // Stored but not listed: an intermediate the type didn't keep.
      await store(PNG, { role: "png", contentType: "image/png", index: 0 });
      return { content: { questions: ["Why?"] }, files: [audio], title: "Quiz on X" };
    };
    const definition = defineStudioJob("quiz", run, { storage });
    expect(definition.type).toBe("studio-quiz");
    expect(await runOnce(output.id, definition)).toBe("done");

    expect(seen[0]).toMatchObject({
      status: "running",
      progress: { step: "Writing questions", done: 1, total: 2 },
    });
    const row = await outputRow(output.id);
    expect(row).toMatchObject({
      status: "ready",
      progress: null,
      error: null,
      title: "Quiz on X",
      content: { questions: ["Why?"] },
      files: [{ role: "mp3", contentType: "audio/mpeg", size: MP3.length }],
    });
    // Only the listed file is kept.
    expect(stored(root)).toEqual([row!.files[0]!.key]);
    expect((await jobsOf(output.id)).map((job) => job.status)).toEqual(["done"]);
  });

  test("a failure for the user: failed with its message, its files removed", async () => {
    const { root, storage } = roots.fresh();
    const { output } = await queued();
    const definition = defineStudioJob(
      "quiz",
      async (_row, { store }) => {
        await store(MP3, { role: "mp3", contentType: "audio/mpeg" });
        throw new JobError("These sources have no questions in them.", {
          retryable: false,
        });
      },
      { storage },
    );
    expect(await runOnce(output.id, definition)).toBe("failed");
    expect(await outputRow(output.id)).toMatchObject({
      status: "failed",
      error: "These sources have no questions in them.",
      content: null,
      files: [],
    });
    expect(stored(root)).toEqual([]);
  });

  test("an unexpected error is retried, then shown as the generic message", async () => {
    const { root, storage } = roots.fresh();
    const { output } = await queued();
    let runs = 0;
    const definition = defineStudioJob(
      "quiz",
      async (_row, { store }) => {
        runs++;
        await store(MP3, { role: "mp3", contentType: "audio/mpeg" });
        throw new Error("socket hang up");
      },
      { storage },
    );
    const errors: unknown[] = [];
    expect(await runOnce(output.id, definition, { errors })).toBe("retrying");
    // Between attempts it stays running, with nothing stored.
    expect((await outputRow(output.id))!.status).toBe("running");
    expect(stored(root)).toEqual([]);
    await dueNow(output.id);
    expect(await runOnce(output.id, definition, { errors })).toBe("failed");
    expect(runs).toBe(2);
    expect(await outputRow(output.id)).toMatchObject({
      status: "failed",
      error: MESSAGES.unexpected,
    });
    expect(stored(root)).toEqual([]);
    expect(errors).toHaveLength(2);
  });

  test("timed out on its last attempt: failed as too long", async () => {
    const { storage } = roots.fresh();
    const { output } = await queued();
    await getDb()
      .update(schema.job)
      .set({ attempts: 1 })
      .where(sql`${payloadField("outputId")} = ${output.id}`);
    const definition = defineStudioJob(
      "quiz",
      async (_row, { signal }) => {
        await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        });
        return { content: {} };
      },
      { storage, timeoutMs: 50 },
    );
    expect(await runOnce(output.id, definition)).toBe("failed");
    expect(await outputRow(output.id)).toMatchObject({
      status: "failed",
      error: MESSAGES.timeout,
    });
  });

  test("a shutdown mid-run: the job goes back to the queue, the files go, the output waits", async () => {
    const { root, storage } = roots.fresh();
    const { output } = await queued();
    const shutdown = new AbortController();
    const definition = defineStudioJob(
      "quiz",
      async (_row, { signal, store }) => {
        await store(MP3, { role: "mp3", contentType: "audio/mpeg" });
        shutdown.abort();
        signal.throwIfAborted();
        return { content: {} };
      },
      { storage },
    );
    expect(await runOnce(output.id, definition, { signal: shutdown.signal })).toBe(
      "released",
    );
    expect((await outputRow(output.id))!.status).toBe("running");
    expect((await jobsOf(output.id)).map((job) => job.status)).toEqual(["queued"]);
    expect(stored(root)).toEqual([]);
  });

  test("a run that ignores the shutdown and returns: nothing is finished or kept", async () => {
    const { root, storage } = roots.fresh();
    const { output } = await queued();
    const shutdown = new AbortController();
    const definition = defineStudioJob(
      "quiz",
      async (_row, { store }) => {
        const file = await store(MP3, { role: "mp3", contentType: "audio/mpeg" });
        shutdown.abort();
        return { content: {}, files: [file] };
      },
      { storage },
    );
    expect(await runOnce(output.id, definition, { signal: shutdown.signal })).toBe(
      "released",
    );
    expect((await outputRow(output.id))!.status).toBe("running");
    expect(stored(root)).toEqual([]);
  });

  test("deleted while it runs: stopped at the next progress step, done, files removed", async () => {
    const { root, storage } = roots.fresh();
    const { user, output } = await queued();
    let after = false;
    const definition = defineStudioJob(
      "quiz",
      async (_row, { progress, store, signal }) => {
        await store(MP3, { role: "mp3", contentType: "audio/mpeg" });
        await deleteStudioOutput(user.id, output.id, { storage });
        await progress("Recording");
        after = true;
        expect(signal.aborted).toBe(true);
        return { content: {} };
      },
      { storage },
    );
    expect(await runOnce(output.id, definition)).toBe("done");
    expect(after).toBe(false);
    expect(await outputRow(output.id)).toBeUndefined();
    expect(stored(root)).toEqual([]);
  });

  test("deleted just before it finishes: its files are removed", async () => {
    const { root, storage } = roots.fresh();
    const { user, output } = await queued();
    const definition = defineStudioJob(
      "quiz",
      async (_row, { store }) => {
        const file = await store(MP3, { role: "mp3", contentType: "audio/mpeg" });
        await deleteStudioOutput(user.id, output.id, { storage });
        return { content: {}, files: [file] };
      },
      { storage },
    );
    expect(await runOnce(output.id, definition)).toBe("done");
    expect(stored(root)).toEqual([]);
  });

  // Review 5.1: a put still writing when the run failed came back after the cleanup.
  test("a file still being stored when the run fails is removed once it's written", async () => {
    const { root, storage } = roots.fresh();
    const { output } = await queued();
    const slow = Promise.withResolvers<void>();
    const written = Promise.withResolvers<void>();
    const delayed: Storage = {
      ...storage,
      async put(data, opts) {
        await slow.promise;
        const result = await storage.put(data, opts);
        written.resolve();
        return result;
      },
    };
    const definition = defineStudioJob(
      "quiz",
      async (_row, { store }) => {
        await Promise.all([
          store(PNG, { role: "png", contentType: "image/png", index: 0 }),
          Promise.reject(new JobError("The slides failed.", { retryable: false })),
        ]);
        return { content: {} };
      },
      { storage: delayed },
    );
    expect(await runOnce(output.id, definition)).toBe("failed");
    slow.resolve();
    await written.promise;
    // The late put's own cleanup runs right after it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stored(root)).toEqual([]);
  });

  test("an output already gone or settled: nothing runs", async () => {
    const { storage } = roots.fresh();
    const { output } = await queued();
    let runs = 0;
    const definition = defineStudioJob(
      "quiz",
      async () => {
        runs++;
        return { content: {} };
      },
      { storage },
    );
    await failOutput(output.id, "Settled.");
    expect(await runOnce(output.id, definition)).toBe("done");
    const other = await queued();
    await deleteStudioOutput(other.user.id, other.output.id, { storage });
    expect(await runOnce(other.output.id, definition)).toBe("done");
    expect(runs).toBe(0);
    expect((await outputRow(output.id))!.error).toBe("Settled.");
  });

  test("a file in the result that it didn't store: an error, nothing kept", async () => {
    const { root, storage } = roots.fresh();
    const { output } = await queued();
    const outside = await storage.put(MP3, { contentType: "audio/mpeg" });
    const definition = defineStudioJob(
      "quiz",
      async (_row, { store }) => {
        await store(PNG, { role: "png", contentType: "image/png" });
        return {
          content: {},
          files: [{ role: "mp3", contentType: "audio/mpeg", ...outside }],
        };
      },
      { storage },
    );
    expect(await runOnce(output.id, definition)).toBe("retrying");
    expect((await outputRow(output.id))!.files).toEqual([]);
    // The outside file is left alone; the stored one is removed.
    expect(stored(root)).toEqual([outside.key]);
  });

  test("another type's output: failed, not made as this type", async () => {
    const { storage } = roots.fresh();
    const { output } = await queued();
    // The quiz's job, run by a definition registered under its type name, for flashcards.
    const flashcards = defineStudioJob("flashcards", async () => ({ content: {} }), {
      storage,
    });
    const job = await claimOutputJob(output.id);
    const outcome = await runJob(
      { ...job, type: flashcards.type },
      {
        registry: createRegistry([flashcards]),
        signal: new AbortController().signal,
      },
    );
    expect(outcome).toBe("failed");
    expect(await outputRow(output.id)).toMatchObject({
      status: "failed",
      error: MESSAGES.unexpected,
    });
  });
});

async function setJob(outputId: string, values: PgUpdateSetSource<typeof schema.job>) {
  await getDb()
    .update(schema.job)
    .set(values)
    .where(sql`${payloadField("outputId")} = ${outputId}`);
}

describe("reconcileStudioOutputs", () => {
  test("an output whose job failed without settling it: failed", async () => {
    const { output } = await queued();
    await setJob(output.id, {
      status: "failed",
      updatedAt: sql`now() - interval '5 minutes'`,
    });
    expect(await reconcileStudioOutputs()).toBeGreaterThanOrEqual(1);
    expect(await outputRow(output.id)).toMatchObject({
      status: "failed",
      error: MESSAGES.unexpected,
    });
  });

  test("a running output whose job is gone (pruned, or never queued): failed", async () => {
    const { output } = await queued();
    await getDb()
      .update(schema.studioOutput)
      .set({ status: "running" })
      .where(sql`${schema.studioOutput.id} = ${output.id}`);
    await getDb()
      .delete(schema.job)
      .where(sql`${payloadField("outputId")} = ${output.id}`);
    await reconcileStudioOutputs();
    expect((await outputRow(output.id))!.status).toBe("failed");
  });

  test("a job type the worker doesn't know: failed once the grace is over", async () => {
    const { output } = await queued();
    const job = await claimOutputJob(output.id);
    const errors: unknown[] = [];
    expect(
      await runJob(job, {
        registry: createRegistry([]),
        signal: new AbortController().signal,
        onError: (error) => errors.push(error),
      }),
    ).toBe("failed");
    // Within the grace: the job's own onFailed may still be on its way.
    await reconcileStudioOutputs();
    expect((await outputRow(output.id))!.status).toBe("queued");
    await reconcileStudioOutputs({ graceMs: 0 });
    expect((await outputRow(output.id))!.status).toBe("failed");
  });

  test("outputs with a queued or running job, or a settled one, are left alone", async () => {
    const waiting = await queued();
    const running = await queued();
    await claimOutputJob(running.output.id);
    const ready = await queued();
    await setJob(ready.output.id, {
      status: "done",
      updatedAt: sql`now() - interval '1 day'`,
    });
    await getDb()
      .update(schema.studioOutput)
      .set({ status: "ready" })
      .where(sql`${schema.studioOutput.id} = ${ready.output.id}`);
    await reconcileStudioOutputs({ graceMs: 0 });
    expect((await outputRow(waiting.output.id))!.status).toBe("queued");
    expect((await outputRow(running.output.id))!.status).toBe("queued");
    expect((await outputRow(ready.output.id))!.status).toBe("ready");
  });
});
