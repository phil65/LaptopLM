import { describe, expect, test } from "bun:test";

import { and, asc, eq, sql } from "drizzle-orm";
import { ZodError } from "zod";

import { createTestUser } from "../../../test/users";

import { createAi } from "@/lib/ai";
import { mockModels } from "@/lib/ai/mock";
import { getDb, schema } from "@/lib/db";
import { createIngestJob, type IngestDeps } from "@/lib/ingest/job";
import {
  createNotebookSummaryJob,
  notebookSummaryJob,
} from "@/lib/ingest/notebook-summary";
import { INGEST, NOTEBOOK_SUMMARY, summarizeWhenSettled } from "@/lib/ingest/queue";
import type { ClaimedJob } from "@/lib/jobs/queue";
import { createRegistry, JobError } from "@/lib/jobs/registry";
import { runJob } from "@/lib/jobs/worker";
import { NotFoundError } from "@/lib/notebooks/access";
import { createNotebook } from "@/lib/notebooks/queries";
import { searchChunks } from "@/lib/search";
import {
  addTextSource,
  renameSource,
  sourcesPanel,
  SourceLimitError,
} from "@/lib/sources/queries";
import { MESSAGES } from "@/lib/usage/errors";

import {
  AnswerNotFoundError,
  createNote,
  createStudioNote,
  deleteNote,
  failStudioNote,
  finishStudioNote,
  getNote,
  listNotes,
  MAX_NOTE_LENGTH,
  NoteError,
  NoteLimitError,
  NoteNotFoundError,
  REINDEX_DELAY_MS,
  StudioBusyError,
  saveAnswerAsNote,
  updateNote,
} from "./queries";

const ai = createAi(mockModels());

// Notes get no summary: a summarize call fails the test.
const deps: IngestDeps = {
  embed: (texts, options) => ai.embedDocuments(texts, options),
  summarize: () => {
    throw new Error("A note must not be summarized");
  },
};

async function setup() {
  const user = await createTestUser();
  const notebook = await createNotebook(user.id);
  return { user, notebook };
}

async function sourceRow(id: string | null) {
  if (!id) return undefined;
  const [row] = await getDb()
    .select()
    .from(schema.source)
    .where(eq(schema.source.id, id));
  return row;
}

function chunksOf(sourceId: string) {
  return getDb()
    .select()
    .from(schema.chunk)
    .where(eq(schema.chunk.sourceId, sourceId))
    .orderBy(asc(schema.chunk.position));
}

function jobsFor(type: string, key: string, value: string) {
  return getDb()
    .select()
    .from(schema.job)
    .where(
      and(eq(schema.job.type, type), sql`${schema.job.payload} ->> ${key} = ${value}`),
    )
    .orderBy(asc(schema.job.createdAt));
}

const queuedIngests = (sourceId: string) =>
  jobsFor(INGEST, "sourceId", sourceId).then((rows) =>
    rows.filter((row) => row.status === "queued"),
  );

// Claims this source's queued ingest job even before its delay is over (claim() would
// take any due job, and other tests' jobs share the table).
async function claimIngest(sourceId: string): Promise<ClaimedJob> {
  const [queued] = await queuedIngests(sourceId);
  if (!queued) throw new Error(`No queued ingest job for ${sourceId}`);
  const [claimed] = await getDb()
    .update(schema.job)
    .set({
      status: "running",
      attempts: sql`${schema.job.attempts} + 1`,
      lockedBy: crypto.randomUUID(),
      lockedUntil: sql`now() + interval '30 seconds'`,
    })
    .where(eq(schema.job.id, queued.id))
    .returning();
  return claimed as ClaimedJob;
}

async function ingest(sourceId: string, overrides: Partial<IngestDeps> = {}) {
  const job = await claimIngest(sourceId);
  return runJob(job, {
    registry: createRegistry([
      createIngestJob({ ...deps, ...overrides }),
      notebookSummaryJob,
    ]),
    signal: new AbortController().signal,
  });
}

async function storedAnswer(
  notebookId: string,
  values: Partial<typeof schema.chatMessage.$inferInsert> = {},
) {
  const [row] = await getDb()
    .insert(schema.chatMessage)
    .values({
      notebookId,
      clientId: crypto.randomUUID(),
      role: "assistant",
      text: "Plates move [1]. See [the map](javascript:alert(1)) and [docs](https://example.com) [2].",
      citations: [
        {
          n: 1,
          sourceId: crypto.randomUUID(),
          sourceTitle: "Geology",
          page: 3,
          pageLabel: "iii",
          passage: "Plates move a few centimetres a year.",
        },
        {
          n: 2,
          sourceId: crypto.randomUUID(),
          sourceTitle: "Maps",
          page: null,
          pageLabel: null,
          passage: "A map of the plates.",
        },
      ],
      ...values,
    })
    .returning();
  return row!;
}

// Notes start unticked (exploration F2): ticked here where a test searches one.
async function tick(sourceId: string) {
  await getDb()
    .update(schema.source)
    .set({ selected: true })
    .where(eq(schema.source.id, sourceId));
}

function search(notebookId: string, sourceIds: string[], query: string) {
  return searchChunks(
    { notebookId, sourceIds, query },
    { embedQuery: (text, options) => ai.embedQuery(text, options) },
  );
}

describe("creating notes", () => {
  test("a manual note gets an unselected source of kind note, queued for indexing after a short delay", async () => {
    const { user, notebook } = await setup();
    const before = Date.now();
    const note = await createNote(user.id, notebook.id, {
      title: "  My  idea ",
      markdown: "# Idea\n\nRaw <b>html</b> and [x](javascript:alert(1)) are mine\0.",
    });
    expect(note).toMatchObject({
      kind: "manual",
      title: "My idea",
      status: "ready",
      studioType: null,
      citations: [],
      // The user's own text, as it is, without NUL.
      markdown: "# Idea\n\nRaw <b>html</b> and [x](javascript:alert(1)) are mine.",
    });
    const source = await sourceRow(note.sourceId);
    expect(source).toMatchObject({
      notebookId: notebook.id,
      kind: "note",
      status: "queued",
      // Kept apart from the sources until ticked (exploration F2).
      selected: false,
      title: "My idea",
      markdown: note.markdown,
    });
    const jobs = await queuedIngests(source!.id);
    expect(jobs.map((job) => job.dedupeKey)).toEqual([`ingest:${source!.id}`]);
    expect(jobs[0]!.runAfter.getTime()).toBeGreaterThanOrEqual(
      before + REINDEX_DELAY_MS - 1000,
    );
  });

  test("without a title, the first line is the title; an empty note is a new note", async () => {
    const { user, notebook } = await setup();
    const first = await createNote(user.id, notebook.id, {
      title: "",
      markdown: "\n## Plate tectonics\nMore",
    });
    expect(first.title).toBe("Plate tectonics");
    const empty = await createNote(user.id, notebook.id, { markdown: "" });
    expect(empty.title).toBe("New note");
  });

  test("input is validated", async () => {
    const { user, notebook } = await setup();
    for (const input of [
      { title: "a\u0007b", markdown: "x" },
      { title: "t".repeat(201), markdown: "x" },
      { markdown: "x".repeat(MAX_NOTE_LENGTH + 1) },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one case after another
      await expect(createNote(user.id, notebook.id, input)).rejects.toThrow(ZodError);
    }
  });

  test("at most maxNotes per notebook, studio notes included; notes don't count as sources", async () => {
    const { user, notebook } = await setup();
    await createNote(user.id, notebook.id, { markdown: "one" }, { maxNotes: 2 });
    await createStudioNote(
      user.id,
      notebook.id,
      { studioType: "faq", title: "FAQ" },
      { maxNotes: 2 },
    );
    await expect(
      createNote(user.id, notebook.id, { markdown: "three" }, { maxNotes: 2 }),
    ).rejects.toThrow(NoteLimitError);
    // The source limit sees no notes: one source fits into a limit of one.
    await addTextSource(user.id, notebook.id, { text: "A source" }, { maxSources: 1 });
    await expect(
      addTextSource(user.id, notebook.id, { text: "Another" }, { maxSources: 1 }),
    ).rejects.toThrow(SourceLimitError);
  });

  test("concurrent creates don't pass the limit", async () => {
    const { user, notebook } = await setup();
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, index) =>
        createNote(user.id, notebook.id, { markdown: `n${index}` }, { maxNotes: 3 }),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
    expect(await listNotes(user.id, notebook.id)).toHaveLength(3);
  });
});

// Security review (Gemini limits #5): every new note is an indexing job.
describe("the rate of new notes", () => {
  test("new notes count against the per-minute rate", async () => {
    const { user, notebook } = await setup();
    await createNote(user.id, notebook.id, { markdown: "one" }, { requestsPerMinute: 1 });
    await expect(
      createNote(user.id, notebook.id, { markdown: "two" }, { requestsPerMinute: 1 }),
    ).rejects.toMatchObject({ kind: "rate", message: MESSAGES.rate });
  });

  test("edits that index again have their own rate; a refused one isn't saved", async () => {
    const { user, notebook } = await setup();
    const note = await createNote(user.id, notebook.id, { markdown: "one" });
    const limit = { editsPerMinute: 2 };
    await updateNote(user.id, note.id, { markdown: "two" }, limit);
    // A title alone indexes nothing: not counted.
    await updateNote(user.id, note.id, { title: "Renamed" }, limit);
    await updateNote(user.id, note.id, { markdown: "three" }, limit);
    await expect(
      updateNote(user.id, note.id, { markdown: "four" }, limit),
    ).rejects.toMatchObject({ kind: "rate" });
    expect((await getNote(user.id, note.id)).markdown).toBe("three");
  });
});

describe("ownership", () => {
  test("another user's notebook, note or answer is not found", async () => {
    const { user, notebook } = await setup();
    const other = await setup();
    const theirs = await createNote(other.user.id, other.notebook.id, {
      markdown: "Theirs",
    });
    const theirAnswer = await storedAnswer(other.notebook.id);

    await expect(
      createNote(user.id, other.notebook.id, { markdown: "x" }),
    ).rejects.toThrow(NotFoundError);
    await expect(listNotes(user.id, other.notebook.id)).rejects.toThrow(NotFoundError);
    await expect(getNote(user.id, theirs.id)).rejects.toThrow(NoteNotFoundError);
    await expect(updateNote(user.id, theirs.id, { title: "Mine" })).rejects.toThrow(
      NoteNotFoundError,
    );
    await expect(deleteNote(user.id, theirs.id)).rejects.toThrow(NoteNotFoundError);
    await expect(getNote(user.id, "not-a-uuid")).rejects.toThrow(NoteNotFoundError);
    // Their answer, through their notebook or through mine.
    await expect(
      saveAnswerAsNote(user.id, other.notebook.id, theirAnswer.clientId),
    ).rejects.toThrow(NotFoundError);
    await expect(
      saveAnswerAsNote(user.id, notebook.id, theirAnswer.clientId),
    ).rejects.toThrow(AnswerNotFoundError);
    await expect(saveAnswerAsNote(user.id, notebook.id, "nope")).rejects.toThrow(
      AnswerNotFoundError,
    );

    expect(await getNote(other.user.id, theirs.id)).toMatchObject({ title: "Theirs" });
    expect(await listNotes(user.id, notebook.id)).toEqual([]);
  });
});

describe("saving an answer", () => {
  test("copies its text (sanitized) and citations; the index leaves the markers out", async () => {
    const { user, notebook } = await setup();
    const answer = await storedAnswer(notebook.id);
    const note = await saveAnswerAsNote(user.id, notebook.id, answer.clientId);
    expect(note.kind).toBe("saved_answer");
    expect(note.markdown).toBe(
      "Plates move [1]. See the map and [docs](https://example.com) [2].",
    );
    expect(note.citations).toEqual(answer.citations);
    // No question before it: the answer's first sentence, without Markdown.
    expect(note.title).toBe("Plates move.");
    const source = await sourceRow(note.sourceId);
    expect(source?.markdown).toBe(
      "Plates move. See the map and [docs](https://example.com).",
    );
    expect((await getNote(user.id, note.id)).citations).toEqual(answer.citations);
  });

  test("titled by the question it answers (exploration F4)", async () => {
    const { user, notebook } = await setup();
    await storedAnswer(notebook.id, { role: "user", text: "An older question?" });
    await storedAnswer(notebook.id, {
      role: "user",
      text: "How long was a keeper's **shift**?",
    });
    const answer = await storedAnswer(notebook.id, {
      text: "* **Shift Duration:** A keeper's shift was six weeks [1].",
    });
    // A later question isn't this answer's.
    await storedAnswer(notebook.id, { role: "user", text: "And then?" });
    const note = await saveAnswerAsNote(user.id, notebook.id, answer.clientId);
    expect(note.title).toBe("How long was a keeper's shift?");
  });

  test("its text can't be replaced, only its title (security review INPUT-1)", async () => {
    const { user, notebook } = await setup();
    const answer = await storedAnswer(notebook.id);
    const note = await saveAnswerAsNote(user.id, notebook.id, answer.clientId);
    // Text that would keep the app's process in micromark for seconds, were it parsed.
    const hostile = "[".repeat(4000) + "a" + "](javascript:x)".repeat(4000);
    const begun = performance.now();
    await expect(updateNote(user.id, note.id, { markdown: hostile })).rejects.toThrow(
      "Only your own notes can be edited.",
    );
    expect(performance.now() - begun).toBeLessThan(1000);
    const renamed = await updateNote(user.id, note.id, { title: "Plates" });
    expect(renamed).toMatchObject({ title: "Plates", markdown: note.markdown });
  });

  test("found by its ID in the chat (useChat's), not by the row's", async () => {
    const { user, notebook } = await setup();
    const answer = await storedAnswer(notebook.id, { clientId: "nV3kQ9xLmP2aB7cD" });
    const note = await saveAnswerAsNote(user.id, notebook.id, "nV3kQ9xLmP2aB7cD");
    expect(note.citations).toEqual(answer.citations);
    await expect(saveAnswerAsNote(user.id, notebook.id, answer.id)).rejects.toThrow(
      AnswerNotFoundError,
    );
  });

  test("a question, or an answer without text, can't be saved", async () => {
    const { user, notebook } = await setup();
    const question = await storedAnswer(notebook.id, { role: "user", text: "Why?" });
    await expect(
      saveAnswerAsNote(user.id, notebook.id, question.clientId),
    ).rejects.toThrow(AnswerNotFoundError);
    const stopped = await storedAnswer(notebook.id, { text: "  ", status: "stopped" });
    await expect(
      saveAnswerAsNote(user.id, notebook.id, stopped.clientId),
    ).rejects.toThrow(NoteError);
  });
});

describe("indexing", () => {
  test("a note is indexed without a summary and found by hybrid search like a source", async () => {
    const { user, notebook } = await setup();
    const text = await addTextSource(user.id, notebook.id, {
      text: "Volcanoes erupt along the ring of fire.",
    });
    await ingest(text.id, {
      summarize: async () => ({ summary: "Volcanoes.", topics: [], questions: [] }),
    });
    const note = await createNote(user.id, notebook.id, {
      title: "Subduction",
      markdown: "Oceanic crust sinks beneath continental crust in subduction zones.",
    });
    expect(await ingest(note.sourceId!)).toBe("done");

    const source = await sourceRow(note.sourceId);
    expect(source).toMatchObject({
      status: "ready",
      summary: null,
      topics: [],
      extractionPath: "note",
    });
    expect(await chunksOf(note.sourceId!)).toHaveLength(1);
    // Unticked by default: not searched until the user ticks it.
    const before = await search(
      notebook.id,
      [text.id, note.sourceId!],
      "subduction crust",
    );
    expect(before.every((hit) => hit.sourceId !== note.sourceId)).toBe(true);
    await tick(note.sourceId!);
    const hits = await search(notebook.id, [text.id, note.sourceId!], "subduction crust");
    expect(hits[0]).toMatchObject({ sourceId: note.sourceId, title: "Subduction" });
    // Unticked, it isn't searched.
    await getDb()
      .update(schema.source)
      .set({ selected: false })
      .where(eq(schema.source.id, note.sourceId!));
    const after = await search(notebook.id, [text.id], "subduction crust");
    expect(after.every((hit) => hit.sourceId !== note.sourceId)).toBe(true);
  });

  test("an empty note is ready without chunks; a note repeating a source isn't a duplicate", async () => {
    const { user, notebook } = await setup();
    const empty = await createNote(user.id, notebook.id, { markdown: "  \n" });
    expect(await ingest(empty.sourceId!)).toBe("done");
    expect(await sourceRow(empty.sourceId)).toMatchObject({ status: "ready" });
    expect(await chunksOf(empty.sourceId!)).toEqual([]);

    const text = await addTextSource(user.id, notebook.id, { text: "Same words." });
    await ingest(text.id, {
      summarize: async () => ({ summary: "S.", topics: [], questions: [] }),
    });
    const same = await createNote(user.id, notebook.id, { markdown: "Same words." });
    expect(await ingest(same.sourceId!)).toBe("done");
    expect(await sourceRow(same.sourceId)).toMatchObject({ status: "ready" });
  });

  test("notes neither wait for nor trigger the notebook summary", async () => {
    const { user, notebook } = await setup();
    const note = await createNote(user.id, notebook.id, { markdown: "A pending note." });
    // A note still queued doesn't hold the summary back.
    expect(await getDb().transaction((tx) => summarizeWhenSettled(tx, notebook.id))).toBe(
      true,
    );
    const [summary] = await getDb()
      .delete(schema.job)
      .where(eq(schema.job.dedupeKey, `${NOTEBOOK_SUMMARY}:${notebook.id}`))
      .returning();
    await ingest(note.sourceId!);
    expect(await jobsFor(NOTEBOOK_SUMMARY, "notebookId", notebook.id)).toEqual([]);

    // Its run, with only a ready note: nothing to summarize, and no model call.
    const job = await getDb()
      .insert(schema.job)
      .values({
        ...summary!,
        id: undefined,
        status: "running",
        lockedBy: crypto.randomUUID(),
      })
      .returning();
    const outcome = await runJob(job[0] as ClaimedJob, {
      registry: createRegistry([
        createNotebookSummaryJob({
          generate: () => {
            throw new Error("No model call for notes");
          },
        }),
      ]),
      signal: new AbortController().signal,
    });
    expect(outcome).toBe("done");
    const [row] = await getDb()
      .select({ summaryStatus: schema.notebook.summaryStatus })
      .from(schema.notebook)
      .where(eq(schema.notebook.id, notebook.id));
    expect(row?.summaryStatus).toBe("none");
  });

  test("a title change renames the source without re-indexing", async () => {
    const { user, notebook } = await setup();
    const note = await createNote(user.id, notebook.id, { markdown: "Text" });
    await ingest(note.sourceId!);
    const updated = await updateNote(user.id, note.id, { title: "Renamed" });
    expect(updated.title).toBe("Renamed");
    expect(await sourceRow(note.sourceId)).toMatchObject({
      title: "Renamed",
      status: "ready",
    });
    expect(await queuedIngests(note.sourceId!)).toEqual([]);
    // The same text again changes nothing either.
    await updateNote(user.id, note.id, { markdown: "Text" });
    expect(await queuedIngests(note.sourceId!)).toEqual([]);
  });

  test("quick successive saves queue one re-index, which indexes the last text", async () => {
    const { user, notebook } = await setup();
    const note = await createNote(user.id, notebook.id, { markdown: "First draft." });
    await tick(note.sourceId!);
    await ingest(note.sourceId!);
    for (const markdown of ["Second draft.", "Third draft.", "Final granite draft."]) {
      // oxlint-disable-next-line no-await-in-loop -- saves one after another
      await updateNote(user.id, note.id, { markdown });
    }
    expect(await queuedIngests(note.sourceId!)).toHaveLength(1);
    expect(await sourceRow(note.sourceId)).toMatchObject({ status: "queued" });
    // Until it's indexed again, the note isn't searched.
    expect(await search(notebook.id, [note.sourceId!], "draft")).toEqual([]);

    await ingest(note.sourceId!);
    const chunks = await chunksOf(note.sourceId!);
    expect(chunks.map((row) => row.text)).toEqual(["Final granite draft."]);
    const hits = await search(notebook.id, [note.sourceId!], "granite");
    expect(hits.map((hit) => hit.sourceId)).toEqual([note.sourceId!]);
  });

  test("a save while the note is being indexed: that run writes nothing, the next one indexes the new text", async () => {
    const { user, notebook } = await setup();
    const note = await createNote(user.id, notebook.id, { markdown: "Old basalt text." });
    const outcome = await ingest(note.sourceId!, {
      embed: async (texts, options) => {
        // The user saves while the embeddings are made.
        await updateNote(user.id, note.id, { markdown: "New obsidian text." });
        return ai.embedDocuments(texts, options);
      },
    });
    expect(outcome).toBe("done");
    expect(await sourceRow(note.sourceId)).toMatchObject({ status: "queued" });
    expect(await chunksOf(note.sourceId!)).toEqual([]);

    await ingest(note.sourceId!);
    expect(await sourceRow(note.sourceId)).toMatchObject({ status: "ready" });
    expect((await chunksOf(note.sourceId!)).map((row) => row.text)).toEqual([
      "New obsidian text.",
    ]);
  });
});

describe("review findings", () => {
  test("a run that fails for good after a save leaves the note to the newer job", async () => {
    const { user, notebook } = await setup();
    const note = await createNote(user.id, notebook.id, { markdown: "Old gneiss text." });
    const outcome = await ingest(note.sourceId!, {
      embed: async () => {
        await updateNote(user.id, note.id, { markdown: "New schist text." });
        throw new JobError("Rejected", { retryable: false });
      },
    });
    expect(outcome).toBe("failed");
    expect(await sourceRow(note.sourceId)).toMatchObject({
      status: "queued",
      error: null,
    });
    await ingest(note.sourceId!);
    expect((await chunksOf(note.sourceId!)).map((row) => row.text)).toEqual([
      "New schist text.",
    ]);
  });

  test("renaming a note's source renames the note", async () => {
    const { user, notebook } = await setup();
    const note = await createNote(user.id, notebook.id, { markdown: "x" });
    await renameSource(user.id, note.sourceId!, "Through the source");
    expect((await getNote(user.id, note.id)).title).toBe("Through the source");
  });
});

describe("studio notes", () => {
  test("a streaming note isn't searchable until finished", async () => {
    const { user, notebook } = await setup();
    const note = await createStudioNote(user.id, notebook.id, {
      studioType: "study_guide",
      title: "Study guide",
    });
    expect(note).toMatchObject({ status: "streaming", sourceId: null, kind: "studio" });
    await expect(updateNote(user.id, note.id, { markdown: "Mine" })).rejects.toThrow(
      NoteError,
    );
    const panel = await sourcesPanel(user.id, notebook.id);
    expect(panel.notes).toEqual([
      expect.objectContaining({ id: note.id, status: "streaming", indexStatus: null }),
    ]);

    expect(
      await finishStudioNote(
        note.id,
        "Magma [1] rises. ![x](https://evil.example/p.png) [y](javascript:z)",
        [
          {
            n: 1,
            sourceId: crypto.randomUUID(),
            sourceTitle: "Volcanoes",
            page: null,
            pageLabel: null,
            passage: "Magma rises.",
          },
        ],
      ),
    ).toBe(true);
    const finished = await getNote(user.id, note.id);
    expect(finished).toMatchObject({
      status: "ready",
      markdown: "Magma [1] rises. x y",
      indexStatus: "queued",
      selected: false,
    });
    expect(finished.citations).toHaveLength(1);
    // Finishing twice does nothing.
    expect(await finishStudioNote(note.id, "Again")).toBe(false);

    await ingest(finished.sourceId!);
    await tick(finished.sourceId!);
    const hits = await search(notebook.id, [finished.sourceId!], "magma");
    expect(hits.map((hit) => hit.text)).toEqual(["Magma rises. x y"]);
  });

  test("a failed one stays without a source; a deleted one can't be finished", async () => {
    const { user, notebook } = await setup();
    const failed = await createStudioNote(user.id, notebook.id, {
      studioType: "faq",
      title: "FAQ",
    });
    expect(await failStudioNote(failed.id)).toBe(true);
    expect(await finishStudioNote(failed.id, "Late")).toBe(false);
    expect(await getNote(user.id, failed.id)).toMatchObject({
      status: "failed",
      sourceId: null,
    });

    const deleted = await createStudioNote(user.id, notebook.id, {
      studioType: "faq",
      title: "FAQ 2",
    });
    await deleteNote(user.id, deleted.id);
    expect(await finishStudioNote(deleted.id, "Late")).toBe(false);
    await expect(
      createStudioNote(user.id, notebook.id, { studioType: "../x", title: "T" }),
    ).rejects.toThrow(ZodError);
  });
});

describe("deleting and listing", () => {
  test("deleting a note removes its source and chunks", async () => {
    const { user, notebook } = await setup();
    const note = await createNote(user.id, notebook.id, { markdown: "Deleted soon." });
    await ingest(note.sourceId!);
    expect(await chunksOf(note.sourceId!)).toHaveLength(1);
    await deleteNote(user.id, note.id);
    expect(await sourceRow(note.sourceId)).toBeUndefined();
    expect(await chunksOf(note.sourceId!)).toEqual([]);
    await expect(getNote(user.id, note.id)).rejects.toThrow(NoteNotFoundError);
    await expect(deleteNote(user.id, note.id)).rejects.toThrow(NoteNotFoundError);
  });

  test("removing a note's source (the sources panel) removes the note", async () => {
    const { user, notebook } = await setup();
    const note = await createNote(user.id, notebook.id, { markdown: "x" });
    await getDb().delete(schema.source).where(eq(schema.source.id, note.sourceId!));
    expect(await listNotes(user.id, notebook.id)).toEqual([]);
  });

  test("the panel lists notes apart from sources, with their index state", async () => {
    const { user, notebook } = await setup();
    const text = await addTextSource(user.id, notebook.id, { text: "A source" });
    const first = await createNote(user.id, notebook.id, { markdown: "First" });
    const second = await createNote(user.id, notebook.id, { markdown: "Second" });
    await ingest(first.sourceId!);

    const panel = await sourcesPanel(user.id, notebook.id);
    expect(panel.sources.map((item) => item.id)).toEqual([text.id]);
    expect(panel.notes).toEqual([
      {
        id: first.id,
        kind: "manual",
        studioType: null,
        title: "First",
        status: "ready",
        sourceId: first.sourceId,
        indexStatus: "ready",
        error: null,
        selected: false,
      },
      expect.objectContaining({ id: second.id, indexStatus: "queued" }),
    ]);
    expect((await listNotes(user.id, notebook.id)).map((row) => row.title)).toEqual([
      "First",
      "Second",
    ]);
    expect(await listNotes(user.id, notebook.id)).not.toContainEqual(
      expect.objectContaining({ markdown: expect.anything() }),
    );
  });

  test("one streams at a time per notebook; a stale one is failed instead", async () => {
    const { user, notebook } = await setup();
    const input = { studioType: "faq", title: "FAQ" };
    const first = await createStudioNote(user.id, notebook.id, input);
    await expect(createStudioNote(user.id, notebook.id, input)).rejects.toThrow(
      StudioBusyError,
    );
    // Another notebook isn't affected.
    const other = await createNotebook(user.id);
    await createStudioNote(user.id, other.id, input);
    // Concurrent: one wins.
    expect(await failStudioNote(first.id)).toBe(true);
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => createStudioNote(user.id, notebook.id, input)),
    );
    const won = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    expect(won).toHaveLength(1);
    // Streaming longer than staleAfterMs: left by a crashed process.
    const next = await createStudioNote(user.id, notebook.id, input, { staleAfterMs: 0 });
    expect((await getNote(user.id, won[0]!.id)).status).toBe("failed");
    expect(next.status).toBe("streaming");
  });
});
