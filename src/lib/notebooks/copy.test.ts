import { afterAll, describe, expect, test } from "bun:test";

import { and, eq } from "drizzle-orm";

import { createExample, snapshot } from "../../../test/examples";
import { storageRoots, stored } from "../../../test/studio-outputs";
import { createTestUser } from "../../../test/users";

import { getDb, schema } from "@/lib/db";
import { payloadField } from "@/lib/jobs/queue";
import { LimitError } from "@/lib/usage/errors";
import { updateNote } from "@/lib/notes/queries";
import { fileResponse } from "@/lib/sources/files";
import { removeSource, renameSource, setSourceNote } from "@/lib/sources/queries";

import { EXAMPLE_OWNER_ID, NotFoundError, requireReadableNotebook } from "./access";
import { copyNotebook } from "./copy";
import { createNotebook, deleteNotebook, renameNotebook } from "./queries";

const roots = storageRoots();
afterAll(roots.cleanUp);

function jobsFor(notebookId: string) {
  return getDb()
    .select()
    .from(schema.job)
    .where(eq(payloadField("notebookId"), notebookId));
}

// What a copied source keeps: everything but its IDs and its last change.
function fields({ id: _id, notebookId: _nb, updatedAt: _u, ...rest }: schema.Source) {
  return rest;
}

function embedding(notebookId: string, sourceId: string) {
  return getDb()
    .select({ embedding: schema.chunk.embedding, tsv: schema.chunk.tsv })
    .from(schema.chunk)
    .where(
      and(eq(schema.chunk.notebookId, notebookId), eq(schema.chunk.sourceId, sourceId)),
    );
}

function citation(sourceId: string): schema.ChatCitation {
  return {
    n: 1,
    sourceId,
    sourceTitle: "Cited",
    page: null,
    pageLabel: null,
    passage: "A passage.",
  };
}

describe("copyNotebook", () => {
  test("the user's own notebook with the example's ready sources, chunks, notes and summary", async () => {
    const { storage } = roots.fresh();
    const example = await createExample(storage);
    const user = await createTestUser({ isAnonymous: true });

    const copy = await copyNotebook(user.id, example.notebook.id);

    expect(copy.ownerId).toBe(user.id);
    expect(copy.id).not.toBe(example.notebook.id);
    expect(copy.title).toBe(example.notebook.title);
    expect(copy.emoji).toBe("🧬");
    expect(copy.summary).toBe(example.notebook.summary);
    expect(copy.suggestedQuestions).toEqual(["What is a clean room?"]);
    expect(copy.summaryStatus).toBe("ready");
    // Its basis names the original's source IDs: the copy's own comes with the next run.
    expect(copy.summaryBasis).toBeNull();
    expect((await requireReadableNotebook(user.id, copy.id)).readOnly).toBe(false);

    const original = await snapshot(example.notebook.id);
    const copied = await snapshot(copy.id);
    // Ready sources only (the failed one stays behind), in the same order, with new IDs
    // and everything else as it was.
    const ready = original.sources.filter((source) => source.status === "ready");
    expect(copied.sources.map(fields)).toEqual(ready.map(fields));
    expect(copied.sources.map((source) => source.notebookId)).toEqual(
      ready.map(() => copy.id),
    );
    for (const source of copied.sources) {
      expect(ready.map((item) => item.id)).not.toContain(source.id);
    }
    // The file is named, not duplicated.
    const file = copied.sources.find((source) => source.kind === "file")!;
    expect(file.fileKey).toBe(example.fileKey);

    // Chunks follow their sources, embeddings included (searchable without embedding).
    expect(copied.chunks).toHaveLength(3);
    const byTitle = new Map(copied.sources.map((source) => [source.id, source.title]));
    expect(copied.chunks.map((chunk) => byTitle.get(chunk.sourceId)).toSorted()).toEqual([
      "Clean-room design",
      "Questions to try",
      "The directive",
    ]);
    const [embedded] = await embedding(copy.id, copied.sources[0]!.id);
    const [first] = await embedding(example.notebook.id, example.text.id);
    expect(embedded!.embedding).toEqual(first!.embedding);
    expect(embedded!.tsv).toContain("clean");

    // The note, pointing at its copied source.
    expect(copied.notes).toHaveLength(1);
    const noteSource = copied.sources.find((source) => source.kind === "note")!;
    expect(copied.notes[0]!.sourceId).toBe(noteSource.id);
    expect(copied.notes[0]!.markdown).toBe("Ask about Phoenix.");

    // No chat, no studio outputs, no jobs.
    expect(copied.messages).toEqual([]);
    expect(copied.outputs).toEqual([]);
    expect(await jobsFor(copy.id)).toEqual([]);
  });

  test("the copy's file is served to its owner", async () => {
    const { storage } = roots.fresh();
    const example = await createExample(storage);
    const user = await createTestUser();
    const copy = await copyNotebook(user.id, example.notebook.id);
    const file = (await snapshot(copy.id)).sources.find((s) => s.kind === "file")!;
    const response = await fileResponse(user.id, file.id, { storage });
    expect(await response.text()).toBe("%PDF-1.7 example");
  });

  test("changing or deleting the copy leaves the example and its files as they were", async () => {
    const { root, storage } = roots.fresh();
    const example = await createExample(storage);
    const user = await createTestUser();
    const copy = await copyNotebook(user.id, example.notebook.id);
    const before = await snapshot(example.notebook.id);
    const copied = await snapshot(copy.id);
    const text = copied.sources.find((source) => source.kind === "text")!;
    const file = copied.sources.find((source) => source.kind === "file")!;

    await renameNotebook(user.id, copy.id, "My clean rooms");
    await renameSource(user.id, text.id, "Mine now");
    await setSourceNote(user.id, text.id, "my note");
    await updateNote(user.id, copied.notes[0]!.id, { markdown: "My own text" });
    // The copy's PDF goes: the example still names the file, so it stays.
    await removeSource(user.id, file.id, { storage });
    expect(stored(root)).toContain(example.fileKey);
    await deleteNotebook(user.id, copy.id, { storage });

    expect(await snapshot(example.notebook.id)).toEqual(before);
    expect(stored(root).toSorted()).toEqual(
      [example.fileKey, example.outputKey].toSorted(),
    );
    const response = await fileResponse(user.id, example.file.id, { storage });
    expect(response.status).toBe(200);
  });

  test("rebuilding the example leaves the copies' files; the last one to go removes them", async () => {
    const { root, storage } = roots.fresh();
    const example = await createExample(storage);
    const first = await createTestUser();
    const second = await createTestUser();
    const a = await copyNotebook(first.id, example.notebook.id);
    const b = await copyNotebook(second.id, example.notebook.id);

    // The seed's --reset: the example goes, its studio output's file with it.
    await deleteNotebook(EXAMPLE_OWNER_ID, example.notebook.id, { storage });
    expect(stored(root)).toEqual([example.fileKey]);
    const file = (await snapshot(a.id)).sources.find((s) => s.kind === "file")!;
    expect((await fileResponse(first.id, file.id, { storage })).status).toBe(200);

    await deleteNotebook(first.id, a.id, { storage });
    expect(stored(root)).toEqual([example.fileKey]);
    await deleteNotebook(second.id, b.id, { storage });
    expect(stored(root)).toEqual([]);
  });

  test("notes come with their indexed sources only; citations point at the copies", async () => {
    const user = await createTestUser();
    const notebook = await createNotebook(user.id);
    const [cited, indexed, pending] = await getDb()
      .insert(schema.source)
      .values([
        { notebookId: notebook.id, kind: "text", status: "ready", title: "Cited" },
        { notebookId: notebook.id, kind: "note", status: "ready", title: "Saved" },
        // Saved again a moment ago: its indexing is still queued.
        { notebookId: notebook.id, kind: "note", status: "queued", title: "Edited" },
      ])
      .returning();
    const gone = crypto.randomUUID();
    await getDb()
      .insert(schema.note)
      .values([
        {
          notebookId: notebook.id,
          kind: "saved_answer",
          title: "Saved",
          markdown: "An answer [1] [2].",
          citations: [citation(cited!.id), { ...citation(gone), n: 2 }],
          sourceId: indexed!.id,
        },
        {
          notebookId: notebook.id,
          kind: "manual",
          title: "Edited",
          markdown: "Being indexed.",
          sourceId: pending!.id,
        },
      ]);

    const copy = await copyNotebook(user.id, notebook.id);

    const copied = await snapshot(copy.id);
    expect(copied.notes.map((note) => note.title)).toEqual(["Saved"]);
    const copiedCited = copied.sources.find((source) => source.title === "Cited")!;
    expect(copied.notes[0]!.citations).toEqual([
      citation(copiedCited.id),
      // A source that's gone (or wasn't copied) keeps its ID, as in the original.
      { ...citation(gone), n: 2 },
    ]);
    // The original's note is as it was.
    const original = await snapshot(notebook.id);
    const saved = original.notes.find((note) => note.title === "Saved")!;
    expect(saved.citations[0]!.sourceId).toBe(cited!.id);
  });

  test("a ready summary whose sources are gone doesn't come along", async () => {
    const user = await createTestUser();
    const notebook = await createNotebook(user.id);
    await getDb()
      .update(schema.notebook)
      .set({ summary: "Of a removed source.", summaryStatus: "ready" })
      .where(eq(schema.notebook.id, notebook.id));
    await getDb().insert(schema.source).values({
      notebookId: notebook.id,
      kind: "url",
      status: "queued",
      title: "Coming",
    });

    const copy = await copyNotebook(user.id, notebook.id);

    expect(copy.summary).toBeNull();
    expect(copy.summaryStatus).toBe("none");
  });

  test("a copy of a copy, and of one's own notebook", async () => {
    const { storage } = roots.fresh();
    const example = await createExample(storage);
    const user = await createTestUser();
    const copy = await copyNotebook(user.id, example.notebook.id);
    const again = await copyNotebook(user.id, copy.id);
    expect((await snapshot(again.id)).sources).toHaveLength(3);

    const empty = await createNotebook(user.id, { title: "Empty" });
    const emptyCopy = await copyNotebook(user.id, empty.id);
    expect(emptyCopy.summaryStatus).toBe("none");
    expect((await snapshot(emptyCopy.id)).sources).toEqual([]);
  });

  test("a notebook whose summary is still to come: the copy queues its own", async () => {
    const user = await createTestUser();
    const notebook = await createNotebook(user.id);
    await getDb()
      .insert(schema.source)
      .values({ notebookId: notebook.id, kind: "text", status: "ready", title: "R" });
    const copy = await copyNotebook(user.id, notebook.id);
    expect((await snapshot(copy.id)).notebook!.summaryStatus).toBe("pending");
    expect((await jobsFor(copy.id)).map((job) => job.type)).toEqual(["notebook-summary"]);
  });

  test("a copy counts against the user's notebooks, as a new one does", async () => {
    const { storage } = roots.fresh();
    const example = await createExample(storage);
    const guest = await createTestUser({ isAnonymous: true });
    await createNotebook(guest.id);
    await copyNotebook(guest.id, example.notebook.id, { maxNotebooks: 2 });
    const refused = await copyNotebook(guest.id, example.notebook.id, {
      maxNotebooks: 2,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(LimitError);
    expect((refused as LimitError).message).toContain("at most 2 notebooks");
    const owned = await getDb()
      .select()
      .from(schema.notebook)
      .where(eq(schema.notebook.ownerId, guest.id));
    expect(owned).toHaveLength(2);
  });

  // Security review AUTH-4: delete-and-copy in a loop rewrote every chunk without end.
  test("copies a day are counted, also after deleting them; a failed one isn't", async () => {
    const { storage } = roots.fresh();
    const example = await createExample(storage);
    const guest = await createTestUser({ isAnonymous: true });
    await expect(
      copyNotebook(guest.id, crypto.randomUUID(), { copiesPerDay: 2 }),
    ).rejects.toBeInstanceOf(NotFoundError);
    const first = await copyNotebook(guest.id, example.notebook.id, { copiesPerDay: 2 });
    await deleteNotebook(guest.id, first.id, { storage });
    await copyNotebook(guest.id, example.notebook.id, { copiesPerDay: 2 });
    const refused = await copyNotebook(guest.id, example.notebook.id, {
      copiesPerDay: 2,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(LimitError);
    expect((refused as LimitError).message).toBe(
      "You can make 2 copies a day. Sign in with GitHub for more.",
    );
  });

  test("another user's notebook, a missing one or a malformed ID: not found, nothing made", async () => {
    const owner = await createTestUser();
    const other = await createTestUser();
    const theirs = await createNotebook(owner.id);
    for (const id of [theirs.id, crypto.randomUUID(), "nope"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after another
      await expect(copyNotebook(other.id, id)).rejects.toBeInstanceOf(NotFoundError);
    }
    const mine = await getDb()
      .select()
      .from(schema.notebook)
      .where(eq(schema.notebook.ownerId, other.id));
    expect(mine).toEqual([]);
  });
});
