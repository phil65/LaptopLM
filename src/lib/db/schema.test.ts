import { describe, expect, test } from "bun:test";

import { eq, sql } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";

import { createTestUser } from "../../../test/users";

async function notebookWithSource() {
  const user = await createTestUser();
  const [notebook] = await getDb()
    .insert(schema.notebook)
    .values({ ownerId: user.id })
    .returning();
  const [source] = await getDb()
    .insert(schema.source)
    .values({ notebookId: notebook!.id, kind: "text", title: "Notes" })
    .returning();
  return { notebook: notebook!, source: source! };
}

function vector(first: number): number[] {
  return Array.from({ length: schema.EMBEDDING_DIMENSIONS }, (_, index) =>
    index === 0 ? first : 0,
  );
}

function chunkRow(ids: { notebookId: string; sourceId: string }, position: number) {
  return {
    ...ids,
    position,
    text: "Die Bundesregierung beschließt the Budget 2027.",
    embedding: vector(1),
    startOffset: 0,
    endOffset: 48,
  };
}

describe("chunk", () => {
  test("tsv is generated from the text with config simple", async () => {
    const { notebook, source } = await notebookWithSource();
    const ids = { notebookId: notebook.id, sourceId: source.id };
    const [row] = await getDb().insert(schema.chunk).values(chunkRow(ids, 0)).returning();
    // `simple`: lowercased, no stemming and no stop words, whatever the language.
    expect(row!.tsv).toBe(
      "'2027':6 'beschließt':3 'budget':5 'bundesregierung':2 'die':1 'the':4",
    );
    const [hit] = await getDb()
      .select({ id: schema.chunk.id })
      .from(schema.chunk)
      .where(sql`${schema.chunk.tsv} @@ websearch_to_tsquery('simple', 'Budget 2027')`);
    expect(hit?.id).toBe(row!.id);
    expect(row!.embedding).toEqual(vector(1));
    expect(row!.page).toBeNull();
  });

  test("a position is unique within its source", async () => {
    const { notebook, source } = await notebookWithSource();
    const ids = { notebookId: notebook.id, sourceId: source.id };
    await getDb().insert(schema.chunk).values(chunkRow(ids, 0));
    await expect(
      Promise.resolve(getDb().insert(schema.chunk).values(chunkRow(ids, 0))),
    ).rejects.toThrow();
  });

  test("an embedding of another size is refused", async () => {
    const { notebook, source } = await notebookWithSource();
    const row = { ...chunkRow({ notebookId: notebook.id, sourceId: source.id }, 0) };
    row.embedding = [1, 0, 0];
    const error = await Promise.resolve(getDb().insert(schema.chunk).values(row)).catch(
      (caught: unknown) => caught,
    );
    // Drizzle wraps the database's error.
    expect(String((error as Error).cause)).toContain("expected 768 dimensions, not 3");
  });

  test("deleting a notebook removes its sources and their chunks", async () => {
    const { notebook, source } = await notebookWithSource();
    const ids = { notebookId: notebook.id, sourceId: source.id };
    await getDb()
      .insert(schema.chunk)
      .values([chunkRow(ids, 0), chunkRow(ids, 1)]);

    await getDb().delete(schema.notebook).where(eq(schema.notebook.id, notebook.id));

    expect(
      await getDb().select().from(schema.source).where(eq(schema.source.id, source.id)),
    ).toEqual([]);
    expect(
      await getDb()
        .select()
        .from(schema.chunk)
        .where(eq(schema.chunk.sourceId, source.id)),
    ).toEqual([]);
  });
});

describe("job.dedupe_key", () => {
  test("one queued job per key, but a new one while it runs", async () => {
    const dedupeKey = `notebook-summary:${crypto.randomUUID()}`;
    const job = { type: "notebook-summary", dedupeKey };
    const [first] = await getDb().insert(schema.job).values(job).returning();

    const duplicate = await getDb()
      .insert(schema.job)
      .values(job)
      .onConflictDoNothing()
      .returning();
    expect(duplicate).toEqual([]);

    // Running: a later request must still queue, the running job may have read old state.
    await getDb()
      .update(schema.job)
      .set({ status: "running" })
      .where(eq(schema.job.id, first!.id));
    const [second] = await getDb().insert(schema.job).values(job).returning();
    expect(second!.id).not.toBe(first!.id);
    expect(second).toMatchObject({ status: "queued", attempts: 0, maxAttempts: 3 });
    expect(second!.payload).toEqual({});
  });
});

test("a new notebook has no summary yet", async () => {
  const { notebook } = await notebookWithSource();
  expect(notebook).toMatchObject({
    summary: null,
    suggestedQuestions: [],
    summaryStatus: "none",
  });
});
