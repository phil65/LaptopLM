import { afterAll, describe, expect, test } from "bun:test";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { and, eq, sql } from "drizzle-orm";
import { ZodError } from "zod";

import { createTestUser } from "../../../test/users";

import { getDb, schema } from "@/lib/db";
import { INGEST, NOTEBOOK_SUMMARY } from "@/lib/ingest/queue";
import { NotFoundError } from "@/lib/notebooks/access";
import { createNotebook, deleteNotebook } from "@/lib/notebooks/queries";
import { createNote } from "@/lib/notes/queries";
import { createStorage } from "@/lib/storage";

import {
  addTextSource,
  addUrlSources,
  firstLineTitle,
  getSource,
  listSources,
  removeSource,
  renameSource,
  retrySource,
  setSourceNote,
  sourcesPanel,
  setAllSourcesSelected,
  setSourceSelected,
  SourceLimitError,
  SourceNotFoundError,
} from "./queries";
import { canRetry, PRIVATE_ADDRESS } from "./errors";

const root = mkdtempSync(join(tmpdir(), "laptoplm-sources-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const storage = createStorage(root);

const LIMITS = { maxSources: 50, maxUrls: 10 };

async function setup() {
  const user = await createTestUser();
  const notebook = await createNotebook(user.id);
  return { user, notebook };
}

function sourcesOf(notebookId: string) {
  return getDb()
    .select()
    .from(schema.source)
    .where(eq(schema.source.notebookId, notebookId));
}

function jobsFor(type: string, key: string, value: string) {
  return getDb()
    .select()
    .from(schema.job)
    .where(
      and(eq(schema.job.type, type), sql`${schema.job.payload} ->> ${key} = ${value}`),
    );
}

async function fill(notebookId: string, count: number) {
  await getDb()
    .insert(schema.source)
    .values(
      Array.from({ length: count }, (_, index) => ({
        notebookId,
        kind: "text" as const,
        title: `Filler ${index}`,
        status: "ready" as const,
      })),
    );
}

async function storedFile(notebookId: string) {
  const stored = await storage.put(new TextEncoder().encode("%PDF-1.7"), {
    contentType: "application/pdf",
  });
  const [row] = await getDb()
    .insert(schema.source)
    .values({ notebookId, kind: "file", title: "a.pdf", fileKey: stored.key })
    .returning();
  return { row: row!, key: stored.key };
}

describe("adding sources", () => {
  test("URLs: one source and one ingest job each, the same URL once", async () => {
    const { user, notebook } = await setup();
    const rows = await addUrlSources(
      user.id,
      notebook.id,
      ["https://example.com/a/", " https://example.com/b ", "https://example.com/a/"],
      LIMITS,
    );
    expect(rows.map((row) => [row.kind, row.status, row.originalUrl, row.title])).toEqual(
      [
        ["url", "queued", "https://example.com/a/", "example.com/a"],
        ["url", "queued", "https://example.com/b", "example.com/b"],
      ],
    );
    for (const row of rows) {
      // oxlint-disable-next-line no-await-in-loop -- one look after another
      const jobs = await jobsFor(INGEST, "sourceId", row.id);
      // A page is a quick job (exploration F9).
      expect(jobs.map((job) => [job.status, job.dedupeKey, job.quick])).toEqual([
        ["queued", `ingest:${row.id}`, true],
      ]);
    }
  });

  test("a private address's failure offers no Retry, others do", () => {
    expect(canRetry(PRIVATE_ADDRESS)).toBe(false);
    expect(canRetry("This site couldn't be found.")).toBe(true);
    expect(canRetry(null)).toBe(true);
  });

  test("URLs are validated, each issue naming its line", async () => {
    const { user, notebook } = await setup();
    for (const urls of [
      [],
      // oxlint-disable-next-line no-script-url -- the input under test
      ["javascript:alert(1)"],
      ["ftp://example.com/file"],
      ["https://example.com", "not a url"],
      [`https://example.com/${"a".repeat(2100)}`],
      // The fetch refuses credentials (M1 review): refused here, not stored and failed.
      ["https://alice:s3cret@example.com/doc.pdf"],
      ["https://trusted.org@evil.example/page"],
      ["https://:pw@example.com/"],
      // Never fetched (exploration F13).
      ["http://localhost:3000/"],
      ["http://127.0.0.1:9/private"],
      ["http://[::1]/"],
      ["http://10.0.0.8/admin"],
      ["http://printer.localhost/"],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one case after another
      await expect(addUrlSources(user.id, notebook.id, urls, LIMITS)).rejects.toThrow(
        ZodError,
      );
    }
    const error = await addUrlSources(
      user.id,
      notebook.id,
      ["https://a.example", "nope"],
      LIMITS,
    ).catch((caught: unknown) => caught);
    expect((error as ZodError).issues[0]!.path).toEqual([1]);
    const local = await addUrlSources(
      user.id,
      notebook.id,
      ["http://192.168.1.1/"],
      LIMITS,
    ).catch((caught: unknown) => caught);
    expect((local as ZodError).issues[0]!.message).toBe(PRIVATE_ADDRESS);
    await expect(
      addUrlSources(
        user.id,
        notebook.id,
        Array.from({ length: 3 }, (_, index) => `https://example.com/${index}`),
        { ...LIMITS, maxUrls: 2 },
      ),
    ).rejects.toThrow("Add at most 2 URLs at once");
    expect(await sourcesOf(notebook.id)).toEqual([]);
  });

  test("text: the user's title, else its first line", async () => {
    const { user, notebook } = await setup();
    const titled = await addTextSource(
      user.id,
      notebook.id,
      { title: " Notes ", text: "Hello" },
      LIMITS,
    );
    expect(titled).toMatchObject({ kind: "text", title: "Notes", markdown: "Hello" });
    const invisible = await addTextSource(
      user.id,
      notebook.id,
      { title: "\u200B\u2066", text: "Its first line" },
      LIMITS,
    );
    expect(invisible.title).toBe("Its first line");
    const untitled = await addTextSource(
      user.id,
      notebook.id,
      { text: "\n\n## First line\twith a tab\nSecond" },
      LIMITS,
    );
    expect(untitled.title).toBe("First line with a tab");
    expect(firstLineTitle("a".repeat(100))).toBe(`${"a".repeat(79)}…`);
    // A line of control characters only is no title; the next line is.
    expect(firstLineTitle("\u0001\u0002\nReal heading\nBody")).toBe("Real heading");
    expect(firstLineTitle("\u0001 \u007f")).toBe("Pasted text");
    expect(firstLineTitle("  ## A\u0007title  ")).toBe("A title");
    expect(firstLineTitle("   ")).toBe("Pasted text");
    expect(firstLineTitle("\u200B\u202E\nSecond")).toBe("Second");
    expect(firstLineTitle("Ab\u202Ecd")).toBe("Ab cd");
    for (const input of [
      { text: "  \n " },
      { text: "x", title: "a\nb" },
      { text: "x".repeat(500_001) },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one case after another
      await expect(addTextSource(user.id, notebook.id, input, LIMITS)).rejects.toThrow(
        ZodError,
      );
    }
  });

  test("NUL bytes: stripped from pasted text, a URL with a control character refused", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(
      user.id,
      notebook.id,
      { text: "hello\u0000world\tand a tab" },
      LIMITS,
    );
    expect(added.markdown).toBe("helloworld\tand a tab");
    await expect(
      addTextSource(user.id, notebook.id, { text: "\u0000 \u0000" }, LIMITS),
    ).rejects.toThrow(ZodError);
    for (const url of ["https://example.com/\u0000", "https://example.com/a\nb"]) {
      // oxlint-disable-next-line no-await-in-loop -- one case after another
      await expect(addUrlSources(user.id, notebook.id, [url], LIMITS)).rejects.toThrow(
        ZodError,
      );
    }
    expect(await sourcesOf(notebook.id)).toHaveLength(1);
  });

  test("another user's notebook: not found", async () => {
    const { notebook } = await setup();
    const other = await createTestUser();
    await expect(
      addTextSource(other.id, notebook.id, { text: "x" }, LIMITS),
    ).rejects.toThrow(NotFoundError);
    await expect(
      addUrlSources(other.id, notebook.id, ["https://example.com"], LIMITS),
    ).rejects.toThrow(NotFoundError);
    await expect(listSources(other.id, notebook.id)).rejects.toThrow(NotFoundError);
  });

  test("the limit holds for parallel adds: five at 48 of 50, two get in", async () => {
    const { user, notebook } = await setup();
    await fill(notebook.id, 48);
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, index) =>
        addTextSource(user.id, notebook.id, { text: `Text ${index}` }, LIMITS),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    const refused = results.filter((result) => result.status === "rejected");
    expect(refused).toHaveLength(3);
    for (const result of refused) {
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(SourceLimitError);
    }
    expect(await sourcesOf(notebook.id)).toHaveLength(50);
  });

  test("URLs that don't all fit: none added", async () => {
    const { user, notebook } = await setup();
    await fill(notebook.id, 48);
    await expect(
      addUrlSources(
        user.id,
        notebook.id,
        ["https://example.com/1", "https://example.com/2", "https://example.com/3"],
        LIMITS,
      ),
    ).rejects.toThrow("A notebook can have at most 50 sources.");
    expect(await sourcesOf(notebook.id)).toHaveLength(48);
  });
});

describe("the list and the view", () => {
  test("in the order added, without the file key", async () => {
    const { user, notebook } = await setup();
    const first = await addTextSource(user.id, notebook.id, { text: "One" }, LIMITS);
    const second = await addTextSource(user.id, notebook.id, { text: "Two" }, LIMITS);
    const list = await listSources(user.id, notebook.id);
    expect(list.map((item) => item.id)).toEqual([first.id, second.id]);
    expect(list[0]).toEqual({
      id: first.id,
      kind: "text",
      status: "queued",
      title: "One",
      site: null,
      error: null,
      note: null,
      selected: true,
      contentType: "text/plain",
      originalUrl: null,
      createdAt: first.createdAt,
    });
    const { row } = await storedFile(notebook.id);
    const view = await getSource(user.id, row.id);
    expect(view).not.toHaveProperty("fileKey");
    expect(view.title).toBe("a.pdf");
  });

  test("another user's source, a malformed ID: not found", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: "x" }, LIMITS);
    const other = await createTestUser();
    for (const call of [
      () => getSource(other.id, added.id),
      () => getSource(user.id, "nope"),
      () => retrySource(other.id, added.id),
      () => removeSource(other.id, added.id, { storage }),
      () => setSourceSelected(other.id, added.id, false),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one case after another
      await expect(call()).rejects.toThrow(SourceNotFoundError);
    }
    expect(await sourcesOf(notebook.id)).toHaveLength(1);
  });
});

describe("retry, remove, select", () => {
  test("retry: a failed source is queued again with a new job; others stay", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: "x" }, LIMITS);
    await getDb()
      .update(schema.job)
      .set({ status: "failed" })
      .where(sql`${schema.job.payload} ->> 'sourceId' = ${added.id}`);
    await getDb()
      .update(schema.source)
      .set({ status: "failed", error: "Broken" })
      .where(eq(schema.source.id, added.id));
    const retried = await retrySource(user.id, added.id);
    expect(retried).toMatchObject({ status: "queued", error: null });
    const jobs = await jobsFor(INGEST, "sourceId", added.id);
    expect(jobs.map((job) => job.status).toSorted()).toEqual(["failed", "queued"]);

    // Queued already: nothing changes, no second job.
    expect((await retrySource(user.id, added.id)).status).toBe("queued");
    expect(await jobsFor(INGEST, "sourceId", added.id)).toHaveLength(2);
  });

  test("remove: the row, its chunks and its file go; the summary follows", async () => {
    const { user, notebook } = await setup();
    const { row, key } = await storedFile(notebook.id);
    await getDb()
      .update(schema.source)
      .set({ status: "ready" })
      .where(eq(schema.source.id, row.id));
    await removeSource(user.id, row.id, { storage });
    expect(await sourcesOf(notebook.id)).toEqual([]);
    expect(await storage.get(key)).toBeNull();
    const summaries = await jobsFor(NOTEBOOK_SUMMARY, "notebookId", notebook.id);
    expect(summaries).toHaveLength(1);
  });

  test("select one, select all, select none; notes keep their own boxes", async () => {
    const { user, notebook } = await setup();
    const first = await addTextSource(user.id, notebook.id, { text: "One" }, LIMITS);
    await addTextSource(user.id, notebook.id, { text: "Two" }, LIMITS);
    const note = await createNote(user.id, notebook.id, { markdown: "Mine" });
    const noteSelected = async () => {
      const [row] = await getDb()
        .select({ selected: schema.source.selected })
        .from(schema.source)
        .where(eq(schema.source.id, note.sourceId!));
      return row?.selected;
    };
    await setSourceSelected(user.id, first.id, false);
    const selected = async () =>
      (await listSources(user.id, notebook.id)).map((item) => item.selected);
    expect(await selected()).toEqual([false, true]);
    await setAllSourcesSelected(user.id, notebook.id);
    expect(await selected()).toEqual([true, true]);
    expect(await noteSelected()).toBe(false);
    await setSourceSelected(user.id, note.sourceId!, true);
    await setAllSourcesSelected(user.id, notebook.id, false);
    expect(await selected()).toEqual([false, false]);
    expect(await noteSelected()).toBe(true);
    const other = await createTestUser();
    await expect(setAllSourcesSelected(other.id, notebook.id)).rejects.toThrow(
      NotFoundError,
    );
  });
});

describe("rename, note, the panel's data", () => {
  test("rename: trimmed, one line, never empty; another user's: not found", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: "x" }, LIMITS);
    await renameSource(user.id, added.id, "  Field notes  ");
    expect((await getSource(user.id, added.id)).title).toBe("Field notes");
    // Bidi controls and invisible characters go (M1 review): no reordered download
    // names, no title that looks empty.
    await renameSource(user.id, added.id, "invoice\u202Efdp.exe");
    expect((await getSource(user.id, added.id)).title).toBe("invoice fdp.exe");
    await renameSource(user.id, added.id, "  Field notes  ");
    for (const title of [
      "   ",
      "two\nlines",
      "a".repeat(201),
      "\u200B",
      "\u2066 \u2069",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one case after another
      await expect(renameSource(user.id, added.id, title)).rejects.toThrow(ZodError);
    }
    const other = await createTestUser();
    await expect(renameSource(other.id, added.id, "Mine")).rejects.toThrow(
      SourceNotFoundError,
    );
    expect((await getSource(user.id, added.id)).title).toBe("Field notes");
  });

  test("note: line breaks kept, NUL dropped, empty clears it", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: "x" }, LIMITS);
    await setSourceNote(user.id, added.id, " Advertorial\r\nby the vendor\0 ");
    expect((await getSource(user.id, added.id)).note).toBe("Advertorial\nby the vendor");
    await setSourceNote(user.id, added.id, "  ");
    expect((await getSource(user.id, added.id)).note).toBeNull();
    await expect(setSourceNote(user.id, added.id, "a".repeat(1001))).rejects.toThrow(
      ZodError,
    );
    const other = await createTestUser();
    await expect(setSourceNote(other.id, added.id, "Mine")).rejects.toThrow(
      SourceNotFoundError,
    );
  });

  test("the panel: the sources and the notebook's summary; another user's: not found", async () => {
    const { user, notebook } = await setup();
    await addTextSource(user.id, notebook.id, { title: "One", text: "x" }, LIMITS);
    const panel = await sourcesPanel(user.id, notebook.id);
    expect(panel.notebook).toEqual({
      summary: null,
      summaryStatus: "none",
      suggestedQuestions: [],
    });
    expect(panel.sources.map((item) => item.title)).toEqual(["One"]);
    expect(panel.sources[0]).not.toHaveProperty("markdown");
    const other = await createTestUser();
    await expect(sourcesPanel(other.id, notebook.id)).rejects.toThrow(NotFoundError);
  });
});

describe("deleteNotebook", () => {
  test("removes the notebook's files after its rows", async () => {
    const { user, notebook } = await setup();
    const one = await storedFile(notebook.id);
    const two = await storedFile(notebook.id);
    const elsewhere = await storedFile((await createNotebook(user.id)).id);
    await deleteNotebook(user.id, notebook.id, { storage });
    expect(await sourcesOf(notebook.id)).toEqual([]);
    expect(await storage.get(one.key)).toBeNull();
    expect(await storage.get(two.key)).toBeNull();
    expect(await storage.get(elsewhere.key)).not.toBeNull();
  });

  test("another user's: not found, and its files stay", async () => {
    const { notebook } = await setup();
    const file = await storedFile(notebook.id);
    const other = await createTestUser();
    await expect(deleteNotebook(other.id, notebook.id, { storage })).rejects.toThrow(
      NotFoundError,
    );
    expect(await storage.get(file.key)).not.toBeNull();
  });

  test("waits for a transaction holding the notebook (an upload committing)", async () => {
    const { user, notebook } = await setup();
    const held = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const upload = getDb().transaction(async (tx) => {
      await tx
        .select({ id: schema.notebook.id })
        .from(schema.notebook)
        .where(eq(schema.notebook.id, notebook.id))
        .for("update");
      locked.resolve();
      await held.promise;
      const stored = await storage.put(new TextEncoder().encode("%PDF-1.7"), {
        contentType: "application/pdf",
      });
      await tx.insert(schema.source).values({
        notebookId: notebook.id,
        kind: "file",
        title: "late.pdf",
        fileKey: stored.key,
      });
      return stored.key;
    });
    await locked.promise;
    const deleted = deleteNotebook(user.id, notebook.id, { storage });
    // Long enough for the delete to reach the lock and wait there.
    await sleep(100);
    held.resolve();
    const key = await upload;
    await deleted;
    // Committed first, so collected by the delete.
    expect(await storage.get(key)).toBeNull();
  });
});
