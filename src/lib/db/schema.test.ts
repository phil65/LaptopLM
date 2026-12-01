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

async function typeOf(table: string, column: string, id: string): Promise<unknown> {
  const rows = await getDb().execute<{ type: string }>(
    sql`SELECT jsonb_typeof(${sql.identifier(column)}) AS type FROM ${sql.identifier(table)} WHERE id = ${id}`,
  );
  return rows[0]?.type;
}

// Bun.sql sends a string bound to a jsonb parameter as a JSON string, so a column type that
// stringified first stored `"{\"a\":1}"`: Drizzle read it back fine, SQL saw a string.
describe("jsonb columns", () => {
  test("job.payload is stored as an object and readable with ->>", async () => {
    const payload = { sourceId: crypto.randomUUID(), nested: { n: 1 }, list: [1, "a"] };
    const [row] = await getDb()
      .insert(schema.job)
      .values({ type: "test", payload })
      .returning();
    expect(row!.payload).toEqual(payload);
    expect(await typeOf("job", "payload", row!.id)).toBe("object");
    const [hit] = await getDb()
      .select({ id: schema.job.id })
      .from(schema.job)
      .where(sql`${schema.job.payload}->>'sourceId' = ${payload.sourceId}`);
    expect(hit?.id).toBe(row!.id);
    const [contained] = await getDb()
      .select({ id: schema.job.id })
      .from(schema.job)
      .where(sql`${schema.job.payload} @> ${{ sourceId: payload.sourceId }}::jsonb`);
    expect(contained?.id).toBe(row!.id);

    const [updated] = await getDb()
      .update(schema.job)
      .set({ payload: { sourceId: "other" } })
      .where(eq(schema.job.id, row!.id))
      .returning();
    expect(updated!.payload).toEqual({ sourceId: "other" });
    expect(await typeOf("job", "payload", row!.id)).toBe("object");
  });

  test("empty objects and arrays are written as JSON", async () => {
    const { notebook, source } = await notebookWithSource();
    const [job] = await getDb()
      .insert(schema.job)
      .values({ type: "test", payload: {} })
      .returning();
    expect(job!.payload).toEqual({});
    expect(await typeOf("job", "payload", job!.id)).toBe("object");
    const [inserted] = await getDb()
      .insert(schema.source)
      .values({
        notebookId: notebook.id,
        kind: "text",
        title: "Empty",
        topics: [],
        suggestedQuestions: [],
      })
      .returning();
    expect(inserted).toMatchObject({ topics: [], suggestedQuestions: [] });
    expect(await typeOf("source", "topics", inserted!.id)).toBe("array");
    expect(await typeOf("source", "suggested_questions", inserted!.id)).toBe("array");

    await getDb()
      .update(schema.job)
      .set({ payload: { n: 1 } })
      .where(eq(schema.job.id, job!.id));
    await getDb()
      .update(schema.job)
      .set({ payload: {} })
      .where(eq(schema.job.id, job!.id));
    await getDb()
      .update(schema.source)
      .set({ topics: ["a"], suggestedQuestions: ["b"] })
      .where(eq(schema.source.id, source.id));
    const [updated] = await getDb()
      .update(schema.source)
      .set({ topics: [], suggestedQuestions: [] })
      .where(eq(schema.source.id, source.id))
      .returning();
    expect(updated).toMatchObject({ topics: [], suggestedQuestions: [] });
    await getDb()
      .update(schema.notebook)
      .set({ suggestedQuestions: [] })
      .where(eq(schema.notebook.id, notebook.id));
    expect(await typeOf("job", "payload", job!.id)).toBe("object");
    expect(await typeOf("source", "topics", source.id)).toBe("array");
    expect(await typeOf("source", "suggested_questions", source.id)).toBe("array");
    expect(await typeOf("notebook", "suggested_questions", notebook.id)).toBe("array");
  });

  // Written by an instance that still stringified, or before migration 0004 ran.
  test("a double-encoded row reads back as an object or array", async () => {
    const { notebook, source } = await notebookWithSource();
    const [job] = await getDb().insert(schema.job).values({ type: "test" }).returning();
    await doubleEncode({ job: job!.id, notebook: notebook.id, source: source.id });

    const [readJob] = await getDb()
      .select()
      .from(schema.job)
      .where(eq(schema.job.id, job!.id));
    expect(readJob!.payload).toEqual({ sourceId: "s1" });
    const [readNotebook] = await getDb()
      .select()
      .from(schema.notebook)
      .where(eq(schema.notebook.id, notebook.id));
    expect(readNotebook!.suggestedQuestions).toEqual(["Why?"]);
    const [readSource] = await getDb()
      .select()
      .from(schema.source)
      .where(eq(schema.source.id, source.id));
    expect(readSource).toMatchObject({ topics: ["a"], suggestedQuestions: ["How?"] });
  });

  test("the defaults are an object and arrays", async () => {
    const { notebook, source } = await notebookWithSource();
    const [job] = await getDb().insert(schema.job).values({ type: "test" }).returning();
    expect(await typeOf("job", "payload", job!.id)).toBe("object");
    expect(await typeOf("notebook", "suggested_questions", notebook.id)).toBe("array");
    expect(await typeOf("source", "topics", source.id)).toBe("array");
    expect(await typeOf("source", "suggested_questions", source.id)).toBe("array");
  });

  test("source and notebook arrays are stored as arrays", async () => {
    const { notebook, source } = await notebookWithSource();
    const questions = ["Why?", 'A "quoted" one'];
    const [updatedSource] = await getDb()
      .update(schema.source)
      .set({ topics: ["a", "b"], suggestedQuestions: questions })
      .where(eq(schema.source.id, source.id))
      .returning();
    expect(updatedSource).toMatchObject({
      topics: ["a", "b"],
      suggestedQuestions: questions,
    });
    const [updatedNotebook] = await getDb()
      .update(schema.notebook)
      .set({ suggestedQuestions: questions })
      .where(eq(schema.notebook.id, notebook.id))
      .returning();
    expect(updatedNotebook!.suggestedQuestions).toEqual(questions);

    expect(await typeOf("source", "topics", source.id)).toBe("array");
    expect(await typeOf("source", "suggested_questions", source.id)).toBe("array");
    expect(await typeOf("notebook", "suggested_questions", notebook.id)).toBe("array");
    const rows = await getDb().execute<{ first: string }>(
      sql`SELECT ${schema.source.topics}->>0 AS first FROM ${schema.source} WHERE ${schema.source.id} = ${source.id}`,
    );
    expect(rows[0]?.first).toBe("a");
  });
});

function message(notebookId: string, clientId: string, role: "user" | "assistant") {
  return { notebookId, clientId, role, text: `${role} ${clientId}` };
}

function messagesOf(notebookId: string) {
  return getDb()
    .select()
    .from(schema.chatMessage)
    .where(eq(schema.chatMessage.notebookId, notebookId))
    .orderBy(schema.chatMessage.seq);
}

describe("chat_message", () => {
  test("a new notebook's chat generation is 0; a message's defaults", async () => {
    const { notebook } = await notebookWithSource();
    expect(notebook.chatGeneration).toBe(0);
    const [row] = await getDb()
      .insert(schema.chatMessage)
      .values(message(notebook.id, "q1", "user"))
      .returning();
    expect(row).toMatchObject({ parts: [], citations: [], status: "complete" });
    expect(await typeOf("chat_message", "parts", row!.id)).toBe("array");
    expect(await typeOf("chat_message", "citations", row!.id)).toBe("array");
  });

  test("parts and citations are stored as JSON arrays", async () => {
    const { notebook, source } = await notebookWithSource();
    const parts: schema.ChatMessagePart[] = [
      { type: "search", query: "budget 2027", count: 2 },
      { type: "text", text: "It rises [1]." },
    ];
    const citations: schema.ChatCitation[] = [
      {
        n: 1,
        sourceId: source.id,
        sourceTitle: "Notes",
        page: 17,
        pageLabel: "xv",
        passage: "The budget **rises**.",
      },
    ];
    const [row] = await getDb()
      .insert(schema.chatMessage)
      .values({ ...message(notebook.id, "a1", "assistant"), parts, citations })
      .returning();
    expect(row).toMatchObject({ parts, citations });
    const rows = await getDb().execute<{ passage: string }>(
      sql`SELECT citations->0->>'passage' AS passage FROM chat_message WHERE id = ${row!.id}`,
    );
    expect(rows[0]?.passage).toBe("The budget **rises**.");
  });

  test("seq orders a question and its answer that share a timestamp", async () => {
    const { notebook } = await notebookWithSource();
    // One transaction: now() is its start, so created_at ties.
    await getDb().transaction(async (tx) => {
      await tx.insert(schema.chatMessage).values(message(notebook.id, "q", "user"));
      await tx.insert(schema.chatMessage).values(message(notebook.id, "a", "assistant"));
      await tx.insert(schema.chatMessage).values(message(notebook.id, "q2", "user"));
    });

    const rows = await messagesOf(notebook.id);
    expect(rows.map((row) => row.clientId)).toEqual(["q", "a", "q2"]);
    expect(new Set(rows.map((row) => row.createdAt.getTime())).size).toBe(1);
    expect(rows[0]!.seq).toBeLessThan(rows[1]!.seq);
    expect(rows[1]!.seq).toBeLessThan(rows[2]!.seq);
  });

  test("seq is the database's, never the client's", async () => {
    const { notebook } = await notebookWithSource();
    const error = await getDb()
      .execute(
        sql`INSERT INTO chat_message (notebook_id, client_id, role, text, seq) VALUES (${notebook.id}, 'x', 'user', 'x', 1)`,
      )
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(String((error as Error).cause)).toContain(
      'cannot insert a non-DEFAULT value into column "seq"',
    );
  });

  test("a client ID is unique within its notebook only", async () => {
    const first = await notebookWithSource();
    const second = await notebookWithSource();
    await getDb()
      .insert(schema.chatMessage)
      .values(message(first.notebook.id, "same-id", "user"));

    // A retried question: found again instead of stored twice.
    const retried = await getDb()
      .insert(schema.chatMessage)
      .values(message(first.notebook.id, "same-id", "user"))
      .onConflictDoNothing({
        target: [schema.chatMessage.notebookId, schema.chatMessage.clientId],
      })
      .returning();
    expect(retried).toEqual([]);
    await expect(
      Promise.resolve(
        getDb()
          .insert(schema.chatMessage)
          .values(message(first.notebook.id, "same-id", "assistant")),
      ),
    ).rejects.toThrow();

    // Another notebook's message with the same ID is its own.
    const [other] = await getDb()
      .insert(schema.chatMessage)
      .values(message(second.notebook.id, "same-id", "user"))
      .returning();
    expect(other!.notebookId).toBe(second.notebook.id);
    expect(await messagesOf(first.notebook.id)).toHaveLength(1);
  });

  test("deleting a notebook removes its conversation", async () => {
    const { notebook } = await notebookWithSource();
    const other = await notebookWithSource();
    await getDb()
      .insert(schema.chatMessage)
      .values([
        message(notebook.id, "q", "user"),
        message(notebook.id, "a", "assistant"),
      ]);
    await getDb()
      .insert(schema.chatMessage)
      .values(message(other.notebook.id, "q", "user"));

    await getDb().delete(schema.notebook).where(eq(schema.notebook.id, notebook.id));

    expect(await messagesOf(notebook.id)).toEqual([]);
    expect(await messagesOf(other.notebook.id)).toHaveLength(1);
  });
});

// As the old column type wrote them: the JSON text as a JSON string.
async function doubleEncode(ids: { job: string; notebook: string; source: string }) {
  await getDb().execute(
    sql`UPDATE job SET payload = to_jsonb(${'{"sourceId":"s1"}'}::text) WHERE id = ${ids.job}`,
  );
  await getDb().execute(
    sql`UPDATE notebook SET suggested_questions = to_jsonb(${'["Why?"]'}::text) WHERE id = ${ids.notebook}`,
  );
  await getDb().execute(
    sql`UPDATE source SET topics = to_jsonb(${'["a"]'}::text), suggested_questions = to_jsonb(${'["How?"]'}::text) WHERE id = ${ids.source}`,
  );
}

// As the migrator runs it: every statement in one transaction, which a failing one aborts.
async function runMigration0004(): Promise<void> {
  const file = new URL(
    "../../../drizzle/0004_fix-double-encoded-jsonb.sql",
    import.meta.url,
  );
  const statements = (await Bun.file(file).text()).split("--> statement-breakpoint");
  await getDb().transaction(async (tx) => {
    for (const statement of statements) await tx.execute(sql.raw(statement));
  });
}

test("migration 0004 turns double-encoded rows back into JSON", async () => {
  const { notebook, source } = await notebookWithSource();
  const [job] = await getDb().insert(schema.job).values({ type: "test" }).returning();
  await doubleEncode({ job: job!.id, notebook: notebook.id, source: source.id });
  // Rows whose text isn't JSON jsonb accepts: a \u0000 escape (jsonb has no NUL), and a
  // plain string. The migration leaves them and goes on.
  const [nul] = await getDb().insert(schema.job).values({ type: "test" }).returning();
  await getDb().execute(
    sql`UPDATE job SET payload = to_jsonb(${'{"text":"a\\u0000b"}'}::text) WHERE id = ${nul!.id}`,
  );
  const [plain] = await getDb().insert(schema.job).values({ type: "test" }).returning();
  await getDb().execute(
    sql`UPDATE job SET payload = to_jsonb(${"not json"}::text) WHERE id = ${plain!.id}`,
  );

  await runMigration0004();
  // Again, as on a database where some rows were fixed already.
  await runMigration0004();

  const rows = await getDb().execute<Record<string, unknown>>(sql`
    SELECT
      (SELECT payload->>'sourceId' FROM job WHERE id = ${job!.id}) AS payload,
      (SELECT suggested_questions->>0 FROM notebook WHERE id = ${notebook.id}) AS notebook,
      (SELECT topics->>0 FROM source WHERE id = ${source.id}) AS topics,
      (SELECT suggested_questions->>0 FROM source WHERE id = ${source.id}) AS questions,
      (SELECT payload #>> '{}' FROM job WHERE id = ${nul!.id}) AS nul,
      (SELECT payload #>> '{}' FROM job WHERE id = ${plain!.id}) AS plain
  `);
  expect(rows[0]).toEqual({
    payload: "s1",
    notebook: "Why?",
    topics: "a",
    questions: "How?",
    nul: '{"text":"a\\u0000b"}',
    plain: "not json",
  });
  const [read] = await getDb()
    .select()
    .from(schema.source)
    .where(eq(schema.source.id, source.id));
  expect(read).toMatchObject({ topics: ["a"], suggestedQuestions: ["How?"] });
  // What the migration left still reads, as well as it can.
  const [readNul] = await getDb()
    .select()
    .from(schema.job)
    .where(eq(schema.job.id, nul!.id));
  expect(readNul!.payload).toEqual({ text: "a\u0000b" });
  const [readPlain] = await getDb()
    .select()
    .from(schema.job)
    .where(eq(schema.job.id, plain!.id));
  expect(readPlain!.payload).toBe("not json" as unknown as Record<string, unknown>);
});
