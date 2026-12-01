import { afterAll, describe, expect, spyOn, test } from "bun:test";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { APICallError } from "ai";
import { and, asc, eq, sql } from "drizzle-orm";

import { createTestUser } from "../../../test/users";

import { createAi } from "@/lib/ai";
import { mockModels } from "@/lib/ai/mock";
import { getDb, schema } from "@/lib/db";
import { reapExpired, type ClaimedJob } from "@/lib/jobs/queue";
import { createRegistry, JobError } from "@/lib/jobs/registry";
import { runJob } from "@/lib/jobs/worker";
import { createNotebook } from "@/lib/notebooks/queries";
import { addTextSource, addUrlSources, removeSource } from "@/lib/sources/queries";
import { createStorage } from "@/lib/storage";

import { chunk } from "./chunk";
import { extract as realExtract, ExtractionError, type Extraction } from "./extract";
import {
  contentHash,
  createIngestJob,
  duplicateMessage,
  failureMessage,
  isGenericFileTitle,
  MESSAGES,
  urlTitle,
  type IngestDeps,
} from "./job";
import { notebookSummaryJob } from "./notebook-summary";
import { INGEST, NOTEBOOK_SUMMARY } from "./queue";
import { summarize } from "./summarize";

const ai = createAi(mockModels());
const storageRoot = mkdtempSync(join(tmpdir(), "laptoplm-ingest-test-"));
afterAll(() => rmSync(storageRoot, { recursive: true, force: true }));
const storage = createStorage(storageRoot);

const baseDeps: IngestDeps = {
  extract: realExtract,
  embed: (texts, options) => ai.embedDocuments(texts, options),
  summarize: (input, options) =>
    summarize(input, { ...options, generate: ai.generateObject }),
  storage,
};

function registry(deps: Partial<IngestDeps> = {}) {
  return createRegistry([createIngestJob({ ...baseDeps, ...deps }), notebookSummaryJob]);
}

// A paragraph long enough for several chunks, different per call (no duplicates).
function article(words = 2000, seed = crypto.randomUUID()): string {
  const sentences: string[] = [`# Article ${seed}`, ""];
  for (let index = 0; index < words / 10; index++) {
    sentences.push(`Sentence ${index} of ${seed} talks about plate tectonics and rocks.`);
    if (index % 8 === 7) sentences.push("");
  }
  return sentences.join("\n").trim();
}

async function setup() {
  const user = await createTestUser();
  const notebook = await createNotebook(user.id);
  return { user, notebook };
}

async function sourceRow(id: string): Promise<schema.Source | undefined> {
  const [row] = await getDb()
    .select()
    .from(schema.source)
    .where(eq(schema.source.id, id));
  return row;
}

async function chunksOf(id: string): Promise<schema.Chunk[]> {
  return getDb()
    .select()
    .from(schema.chunk)
    .where(eq(schema.chunk.sourceId, id))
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

const summaryJobs = (notebookId: string) =>
  jobsFor(NOTEBOOK_SUMMARY, "notebookId", notebookId).then((rows) =>
    rows.filter((row) => row.status === "queued"),
  );

// Claims this source's queued ingest job (claim() would take any due job, and other
// tests' jobs share the table), due now even after a backoff.
async function claimIngest(sourceId: string): Promise<ClaimedJob> {
  const queued = (await jobsFor(INGEST, "sourceId", sourceId)).find(
    (row) => row.status === "queued",
  );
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

async function ingest(sourceId: string, deps: Partial<IngestDeps> = {}) {
  const job = await claimIngest(sourceId);
  return runJob(job, {
    registry: registry(deps),
    signal: new AbortController().signal,
  });
}

// A fake extraction: what docler or the URL path would give.
function extracted(
  markdown: string,
  meta: Partial<Extraction["meta"]> = {},
  pageLabels?: (string | null)[],
) {
  return async (): Promise<Extraction> => ({
    markdown,
    meta: {
      title: null,
      author: null,
      site: null,
      publishedAt: null,
      language: null,
      contentType: "application/pdf",
      pageCount: null,
      extraction: "docler:docling",
      finalUrl: null,
      ...meta,
    },
    ...(pageLabels ? { pageLabels } : {}),
  });
}

async function fileSource(notebookId: string, title: string) {
  const stored = await storage.put(new TextEncoder().encode("%PDF-1.7 test"), {
    contentType: "application/pdf",
  });
  const [row] = await getDb()
    .insert(schema.source)
    .values({
      notebookId,
      kind: "file",
      title,
      contentType: "application/pdf",
      size: stored.size,
      fileKey: stored.key,
    })
    .returning();
  await getDb()
    .insert(schema.job)
    .values({
      type: INGEST,
      payload: { sourceId: row!.id },
      dedupeKey: `ingest:${row!.id}`,
    });
  return row!;
}

describe("the ready path", () => {
  test("text: chunks with embeddings, metadata, summary, then the notebook summary", async () => {
    const { user, notebook } = await setup();
    const text = article();
    const added = await addTextSource(user.id, notebook.id, {
      title: "Notes",
      text: `  ${text}\r\n`,
    });
    expect(await ingest(added.id)).toBe("done");

    const row = (await sourceRow(added.id))!;
    expect(row).toMatchObject({
      status: "ready",
      error: null,
      title: "Notes",
      markdown: text,
      contentHash: contentHash(text),
      extractionPath: "text",
      contentType: "text/plain",
      size: new TextEncoder().encode(text).length,
      summary: "Mock summary",
      topics: ["Mock topics 1", "Mock topics 2", "Mock topics 3"],
      suggestedQuestions: ["Mock questions 1", "Mock questions 2", "Mock questions 3"],
      fetchedAt: null,
    });

    const chunks = await chunksOf(added.id);
    const expected = chunk(text, []);
    expect(chunks.length).toBe(expected.length);
    expect(chunks.length).toBeGreaterThan(1);
    for (const [index, stored] of chunks.entries()) {
      expect(stored.position).toBe(index);
      expect(stored.notebookId).toBe(notebook.id);
      expect(stored.text).toBe(text.slice(stored.startOffset, stored.endOffset));
      expect(stored.embedding).toHaveLength(768);
      expect(stored.page).toBeNull();
    }

    expect(await summaryJobs(notebook.id)).toHaveLength(1);
    const [after] = await getDb()
      .select()
      .from(schema.notebook)
      .where(eq(schema.notebook.id, notebook.id));
    expect(after!.summaryStatus).toBe("pending");
    // A status, not a change: the home page's order stays.
    expect(after!.updatedAt).toEqual(notebook.updatedAt);
  });

  test("a PDF: page markers become pages and labels, the file name stays the title", async () => {
    const { notebook } = await setup();
    const source = await fileSource(notebook.id, "Plate tectonics.pdf");
    const markdown = [
      '<!-- docler:page_break {"next_page":1} -->',
      article(400),
      '<!-- docler:page_break {"next_page":2} -->',
      article(400),
    ].join("\n\n");
    let received: unknown;
    const fake = extracted(markdown, { title: "A Paper", pageCount: 2 }, ["i", "ii"]);
    expect(
      await ingest(source.id, {
        extract: async (input) => {
          received = input;
          return fake();
        },
      }),
    ).toBe("done");
    expect(received).toMatchObject({ kind: "file", contentType: "application/pdf" });
    expect(new TextDecoder().decode((received as { bytes: Uint8Array }).bytes)).toBe(
      "%PDF-1.7 test",
    );

    const row = (await sourceRow(source.id))!;
    expect(row.title).toBe("Plate tectonics.pdf");
    expect(row.pageCount).toBe(2);
    expect(row.markdown).not.toContain("docler:page_break");
    const chunks = await chunksOf(source.id);
    expect(chunks[0]).toMatchObject({ page: 1, pageLabel: "i" });
    expect(chunks.at(-1)).toMatchObject({ page: 2, pageLabel: "ii" });
  });

  test("a generic file name gives way to the document's title", async () => {
    const { notebook } = await setup();
    const source = await fileSource(notebook.id, "scan0001.pdf");
    await ingest(source.id, {
      extract: extracted(article(300), { title: "Annual report" }),
    });
    expect((await sourceRow(source.id))!.title).toBe("Annual report");
  });

  test("a URL: the page's title and where it ended, else its host and path", async () => {
    const { user, notebook } = await setup();
    const [titled, untitled] = await addUrlSources(user.id, notebook.id, [
      "https://example.com/a",
      "https://www.example.org/docs/page/",
    ]);
    await ingest(titled!.id, {
      extract: extracted(article(300), {
        title: "The page",
        site: "Example",
        finalUrl: "https://example.com/a?b",
        contentType: "text/html",
        extraction: "readability",
      }),
    });
    expect(await sourceRow(titled!.id)).toMatchObject({
      status: "ready",
      title: "The page",
      site: "Example",
      originalUrl: "https://example.com/a",
      finalUrl: "https://example.com/a?b",
      contentType: "text/html",
      extractionPath: "readability",
      size: null,
    });
    expect((await sourceRow(titled!.id))!.fetchedAt).toBeInstanceOf(Date);

    await ingest(untitled!.id, {
      extract: extracted(article(300), {
        finalUrl: "https://www.example.org/docs/page/",
        contentType: "text/html",
      }),
    });
    expect((await sourceRow(untitled!.id))!.title).toBe("example.org/docs/page");
  });
});

async function converterBusy(): Promise<Extraction> {
  throw new ExtractionError("The converter is busy, try again.", { retryable: true });
}

describe("failures", () => {
  test("a permanent one fails the source with its message, and triggers the summary", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: "x" });
    const outcome = await ingest(added.id, {
      extract: async () => {
        throw new ExtractionError("This PDF has no readable text.");
      },
    });
    expect(outcome).toBe("failed");
    expect(await sourceRow(added.id)).toMatchObject({
      status: "failed",
      error: "This PDF has no readable text.",
    });
    expect(await chunksOf(added.id)).toEqual([]);
    expect(await summaryJobs(notebook.id)).toHaveLength(1);
  });

  test("a transient one is retried, and fails the source after the last attempt", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: "x" });
    expect(await ingest(added.id, { extract: converterBusy })).toBe("retrying");
    expect((await sourceRow(added.id))!.status).toBe("processing");
    expect(await summaryJobs(notebook.id)).toHaveLength(0);
    expect(await ingest(added.id, { extract: converterBusy })).toBe("retrying");
    expect(await ingest(added.id, { extract: converterBusy })).toBe("failed");
    expect(await sourceRow(added.id)).toMatchObject({
      status: "failed",
      error: "The converter is busy, try again.",
    });
    expect(await summaryJobs(notebook.id)).toHaveLength(1);
  });

  test("an unexpected error shows a generic message, never its own", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: "x" });
    await getDb()
      .update(schema.job)
      .set({ maxAttempts: 1 })
      .where(sql`${schema.job.payload} ->> 'sourceId' = ${added.id}`);
    const outcome = await ingest(added.id, {
      extract: async () => {
        throw new Error("connect ECONNREFUSED 10.0.0.3:5432");
      },
    });
    expect(outcome).toBe("failed");
    expect((await sourceRow(added.id))!.error).toBe(MESSAGES.unexpected);
  });

  test("a model refusing the request isn't retried; a busy one is", async () => {
    // The provider's error goes to the log.
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    const { user, notebook } = await setup();
    const refused = new APICallError({
      message: "Bad request",
      url: "https://example.invalid",
      requestBodyValues: {},
      statusCode: 400,
    });
    const busy = new APICallError({
      message: "Quota",
      url: "https://example.invalid",
      requestBodyValues: {},
      statusCode: 429,
    });
    const first = await addTextSource(user.id, notebook.id, { text: article(300) });
    expect(
      await ingest(first.id, {
        embed: async () => {
          throw refused;
        },
      }),
    ).toBe("failed");
    expect((await sourceRow(first.id))!.error).toBe(MESSAGES.rejected);

    const second = await addTextSource(user.id, notebook.id, { text: article(300) });
    expect(
      await ingest(second.id, {
        summarize: async () => {
          throw busy;
        },
      }),
    ).toBe("retrying");
    // Nothing written by the failed attempt.
    expect(await chunksOf(second.id)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test("a worker that died on the last attempt: the reaper fails the source", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: "x" });
    const job = await claimIngest(added.id);
    await getDb()
      .update(schema.source)
      .set({ status: "processing" })
      .where(eq(schema.source.id, added.id));
    await getDb()
      .update(schema.job)
      .set({ attempts: job.maxAttempts, lockedUntil: sql`now() - interval '1 second'` })
      .where(eq(schema.job.id, job.id));
    const definition = createIngestJob(baseDeps);
    await reapExpired({
      onFailed: async (failed) => {
        if (failed.id !== job.id) return;
        await definition.onFailed!({ sourceId: added.id }, { kind: "lease-expired" });
      },
    });
    expect(await sourceRow(added.id)).toMatchObject({
      status: "failed",
      error: MESSAGES.interrupted,
    });
  });

  test("the messages for a timeout and a JobError", () => {
    expect(failureMessage({ kind: "timeout" })).toBe(MESSAGES.timeout);
    expect(
      failureMessage({
        kind: "error",
        error: new JobError("Shown", { retryable: false }),
      }),
    ).toBe("Shown");
  });
});

describe("retries and duplicates", () => {
  test("running again replaces the chunks: none doubled, no duplicate of itself", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: article() });
    expect(await ingest(added.id)).toBe("done");
    const first = await chunksOf(added.id);

    // A retry after a failure late in the first run (its lease lost after the commit).
    await getDb()
      .insert(schema.job)
      .values({
        type: INGEST,
        payload: { sourceId: added.id },
        dedupeKey: `ingest:${added.id}`,
      });
    expect(await ingest(added.id)).toBe("done");
    const second = await chunksOf(added.id);
    expect(second.map((row) => row.text)).toEqual(first.map((row) => row.text));
    expect(second.map((row) => row.id)).not.toEqual(first.map((row) => row.id));
    expect((await sourceRow(added.id))!.status).toBe("ready");

    // A shorter text the next time leaves no chunks of the longer one behind.
    await getDb()
      .insert(schema.job)
      .values({
        type: INGEST,
        payload: { sourceId: added.id },
        dedupeKey: `ingest:${added.id}`,
      });
    await ingest(added.id, { extract: extracted("Short.", { extraction: "text" }) });
    expect((await chunksOf(added.id)).map((row) => row.text)).toEqual(["Short."]);
  });

  test("a failed attempt late in the job, then a retry: written once", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: article() });
    expect(
      await ingest(added.id, {
        summarize: async () => {
          throw new JobError("Summarizing this source failed, try again.", {
            retryable: true,
          });
        },
      }),
    ).toBe("retrying");
    expect(await ingest(added.id)).toBe("done");
    const chunks = await chunksOf(added.id);
    expect(new Set(chunks.map((row) => row.position)).size).toBe(chunks.length);
    expect(chunks.length).toBe(chunk((await sourceRow(added.id))!.markdown!, []).length);
  });

  test("the same content twice in a notebook: the second fails, unless the first failed", async () => {
    const { user, notebook } = await setup();
    const text = article(300);
    const first = await addTextSource(user.id, notebook.id, { title: "First", text });
    const second = await addTextSource(user.id, notebook.id, { title: "Second", text });
    expect(await ingest(first.id)).toBe("done");
    expect(await ingest(second.id)).toBe("failed");
    expect(await sourceRow(second.id)).toMatchObject({
      status: "failed",
      error: duplicateMessage("First"),
    });

    // Another notebook may have it too.
    const other = await createNotebook(user.id);
    const elsewhere = await addTextSource(user.id, other.id, { text });
    expect(await ingest(elsewhere.id)).toBe("done");

    // A failed source holds no content.
    await getDb()
      .update(schema.source)
      .set({ status: "failed" })
      .where(eq(schema.source.id, first.id));
    const third = await addTextSource(user.id, notebook.id, { text });
    expect(await ingest(third.id)).toBe("done");
  });
});

describe("a source removed while its job runs", () => {
  test("mid-job: nothing written, no error", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: article(300) });
    const outcome = await ingest(added.id, {
      extract: async (input, options) => {
        await removeSource(user.id, added.id, { storage });
        return realExtract(input, options);
      },
    });
    expect(outcome).toBe("done");
    expect(await sourceRow(added.id)).toBeUndefined();
    expect(await chunksOf(added.id)).toEqual([]);
  });

  test("before it starts: done at once", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: article(300) });
    const job = await claimIngest(added.id);
    await getDb().delete(schema.source).where(eq(schema.source.id, added.id));
    let called = false;
    const outcome = await runJob(job, {
      registry: registry({
        extract: async (input, options) => {
          called = true;
          return realExtract(input, options);
        },
      }),
      signal: new AbortController().signal,
    });
    expect(outcome).toBe("done");
    expect(called).toBe(false);
  });
});

describe("the notebook summary's trigger", () => {
  test("only once nothing is queued or processing", async () => {
    const { user, notebook } = await setup();
    const first = await addTextSource(user.id, notebook.id, { text: article(300) });
    const second = await addTextSource(user.id, notebook.id, { text: article(300) });
    await ingest(first.id);
    expect(await summaryJobs(notebook.id)).toHaveLength(0);
    await ingest(second.id);
    expect(await summaryJobs(notebook.id)).toHaveLength(1);
  });

  test("two sources finishing at the same time: the summary is queued", async () => {
    const { user, notebook } = await setup();
    const first = await addTextSource(user.id, notebook.id, { text: article() });
    const second = await addTextSource(user.id, notebook.id, { text: article() });
    expect(await Promise.all([ingest(first.id), ingest(second.id)])).toEqual([
      "done",
      "done",
    ]);
    expect(await summaryJobs(notebook.id)).toHaveLength(1);
  });

  test("removing the last pending source triggers it; removing one while another is pending doesn't", async () => {
    const { user, notebook } = await setup();
    const ready = await addTextSource(user.id, notebook.id, { text: article(300) });
    const pending = await addTextSource(user.id, notebook.id, { text: article(300) });
    const other = await addTextSource(user.id, notebook.id, { text: article(300) });
    await ingest(ready.id);
    await removeSource(user.id, pending.id, { storage });
    expect(await summaryJobs(notebook.id)).toHaveLength(0);
    await removeSource(user.id, other.id, { storage });
    expect(await summaryJobs(notebook.id)).toHaveLength(1);
  });
});

describe("titles", () => {
  test("generic file names", () => {
    for (const name of [
      "",
      "Untitled file",
      "source.pdf",
      "document.pdf",
      "Document (3).pdf",
      "IMG_1234.jpg",
      "scan0001.pdf",
      "untitled.docx",
    ]) {
      expect(isGenericFileTitle(name)).toBe(true);
    }
    for (const name of [
      "Plate tectonics.pdf",
      "documentation.pdf",
      "Scanning tunnelling.pdf",
    ]) {
      expect(isGenericFileTitle(name)).toBe(false);
    }
  });

  test("a URL's host and path", () => {
    expect(urlTitle("https://www.example.org/")).toBe("example.org");
    expect(urlTitle("https://example.org/a%20b/c/?q=1")).toBe("example.org/a b/c");
    expect(urlTitle("https://example.org/%E0%A4%A")).toBe("example.org/%E0%A4%A");
  });
});
