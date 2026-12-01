import { describe, expect, test } from "bun:test";

import { and, eq, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

import { aroundNextSelect } from "../../../test/races";
import { createTestUser } from "../../../test/users";

import { getDb, schema } from "@/lib/db";
import { createNotebook } from "@/lib/notebooks/queries";
import { addTextSource, retrySource } from "@/lib/sources/queries";

import { MESSAGES } from "./job";
import { INGEST, NOTEBOOK_SUMMARY } from "./queue";
import { reconcileIngestion } from "./reconcile";

async function setup() {
  const user = await createTestUser();
  const notebook = await createNotebook(user.id);
  return { user, notebook };
}

async function sourceRow(id: string) {
  const [row] = await getDb()
    .select()
    .from(schema.source)
    .where(eq(schema.source.id, id));
  return row!;
}

function jobsFor(type: string, key: string, value: string) {
  return getDb()
    .select()
    .from(schema.job)
    .where(
      and(eq(schema.job.type, type), sql`${schema.job.payload} ->> ${key} = ${value}`),
    );
}

async function setIngestJob(
  sourceId: string,
  values: PgUpdateSetSource<typeof schema.job>,
) {
  await getDb()
    .update(schema.job)
    .set(values)
    .where(
      and(
        eq(schema.job.type, INGEST),
        sql`${schema.job.payload} ->> 'sourceId' = ${sourceId}`,
      ),
    );
}

async function setStatus(sourceId: string, status: schema.Source["status"]) {
  await getDb()
    .update(schema.source)
    .set({ status })
    .where(eq(schema.source.id, sourceId));
}

describe("reconcileIngestion", () => {
  test("a pending source whose job failed (its onFailed never ran) fails, and the summary follows", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: "x" });
    await setStatus(added.id, "processing");
    await setIngestJob(added.id, {
      status: "failed",
      updatedAt: sql`now() - interval '5 minutes'`,
    });
    await reconcileIngestion();
    expect(await sourceRow(added.id)).toMatchObject({
      status: "failed",
      error: MESSAGES.unexpected,
    });
    const summaries = await jobsFor(NOTEBOOK_SUMMARY, "notebookId", notebook.id);
    expect(summaries.map((job) => job.status)).toEqual(["queued"]);
  });

  test("a source with a queued or running job, or one that just ended, is left alone", async () => {
    const { user, notebook } = await setup();
    const queued = await addTextSource(user.id, notebook.id, { text: "a" });
    const running = await addTextSource(user.id, notebook.id, { text: "b" });
    await setStatus(running.id, "processing");
    await setIngestJob(running.id, {
      status: "running",
      updatedAt: sql`now() - interval '5 minutes'`,
    });
    // Failed a moment ago: its own onFailed is about to write the real message.
    const justFailed = await addTextSource(user.id, notebook.id, { text: "c" });
    await setStatus(justFailed.id, "processing");
    await setIngestJob(justFailed.id, { status: "failed" });
    await reconcileIngestion();
    for (const id of [queued.id, running.id, justFailed.id]) {
      // oxlint-disable-next-line no-await-in-loop -- one look after another
      expect((await sourceRow(id)).status).not.toBe("failed");
    }
  });

  test("a stranded source retried meanwhile keeps its new job (M1 review)", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: "x" });
    await setStatus(added.id, "processing");
    await setIngestJob(added.id, {
      status: "failed",
      updatedAt: sql`now() - interval '5 minutes'`,
    });
    // Found stranded; before the sweep fails it, something else did, and the user
    // retried: a new job is queued.
    aroundNextSelect(schema.source, "after", async () => {
      await getDb()
        .update(schema.source)
        .set({ status: "failed", error: "Broken" })
        .where(eq(schema.source.id, added.id));
      await retrySource(user.id, added.id);
    });
    await reconcileIngestion();
    expect(await sourceRow(added.id)).toMatchObject({ status: "queued", error: null });
  });

  test("a summary settled meanwhile isn't made pending again (M1 review)", async () => {
    const { notebook } = await setup();
    await getDb()
      .update(schema.notebook)
      .set({ summaryStatus: "pending" })
      .where(eq(schema.notebook.id, notebook.id));
    // Found waiting; before the sweep locks it, a run finishes it.
    aroundNextSelect(schema.notebook, "after", async () => {
      await getDb()
        .update(schema.notebook)
        .set({ summaryStatus: "ready", summary: "Done." })
        .where(eq(schema.notebook.id, notebook.id));
    });
    expect(await reconcileIngestion()).toEqual({ sources: 0, summaries: 0 });
    const [row] = await getDb()
      .select({ status: schema.notebook.summaryStatus })
      .from(schema.notebook)
      .where(eq(schema.notebook.id, notebook.id));
    expect(row?.status).toBe("ready");
    expect(await jobsFor(NOTEBOOK_SUMMARY, "notebookId", notebook.id)).toEqual([]);
  });

  test("a pending notebook summary without a job gets one", async () => {
    const { notebook } = await setup();
    await getDb()
      .update(schema.notebook)
      .set({ summaryStatus: "pending" })
      .where(eq(schema.notebook.id, notebook.id));
    await reconcileIngestion();
    const jobs = await jobsFor(NOTEBOOK_SUMMARY, "notebookId", notebook.id);
    expect(jobs.map((job) => [job.status, job.dedupeKey])).toEqual([
      ["queued", `notebook-summary:${notebook.id}`],
    ]);
    // Queued now: the next sweep adds none.
    await reconcileIngestion();
    expect(await jobsFor(NOTEBOOK_SUMMARY, "notebookId", notebook.id)).toHaveLength(1);
  });

  test("a pending summary while sources are still pending waits for them", async () => {
    const { user, notebook } = await setup();
    await addTextSource(user.id, notebook.id, { text: "x" });
    await getDb()
      .update(schema.notebook)
      .set({ summaryStatus: "pending" })
      .where(eq(schema.notebook.id, notebook.id));
    await reconcileIngestion();
    expect(await jobsFor(NOTEBOOK_SUMMARY, "notebookId", notebook.id)).toEqual([]);
  });
});
