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
import {
  addTextSource,
  addUrlSources,
  removeSource,
  renameSource,
  retrySource,
} from "@/lib/sources/queries";
import { createStorage } from "@/lib/storage";

import { chunk } from "./chunk";
import { extract as realExtract, ExtractionError, type Extraction } from "./extract";
import {
  contentHash,
  createIngestJob,
  duplicateMessage,
  failureMessage,
  isGenericFileTitle,
  isMachineFileName,
  markFailed,
  MESSAGES,
  urlTitle,
  type IngestDeps,
} from "./job";
import { notebookSummaryJob } from "./notebook-summary";
import { enqueueIngest, INGEST, NOTEBOOK_SUMMARY } from "./queue";
import { summarize } from "./summarize";
import { mockYouTubeFetch } from "./extract/youtube-mock";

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

// Errors the worker reports (onError) go to `errors` when given.
async function ingest(
  sourceId: string,
  deps: Partial<IngestDeps> = {},
  errors?: unknown[],
) {
  const job = await claimIngest(sourceId);
  return runJob(job, {
    registry: registry(deps),
    signal: new AbortController().signal,
    onError: errors ? (error) => errors.push(error) : undefined,
  });
}

// A queued ingest job for a source, as a stale or repeated run would see it.
async function requeue(sourceId: string) {
  await getDb()
    .insert(schema.job)
    .values({ type: INGEST, payload: { sourceId }, dedupeKey: `ingest:${sourceId}` });
}

function providerError(statusCode: number, message = "Provider says no") {
  return new APICallError({
    message,
    url: "https://example.invalid",
    requestBodyValues: {},
    statusCode,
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

  test("page markers mean something only in docling's output (M1 review)", async () => {
    const { user, notebook } = await setup();
    const marker = '<!-- docler:page_break {"next_page":42} -->';
    const text = `${article(300)}\n\n${marker}\n\n${article(300)}`;
    const pasted = await addTextSource(user.id, notebook.id, { text });
    expect(await ingest(pasted.id)).toBe("done");
    expect((await sourceRow(pasted.id))!.markdown).toContain(marker);
    expect((await chunksOf(pasted.id)).every((row) => row.page === null)).toBe(true);

    const page = await fileSource(notebook.id, "Slides.pptx");
    await ingest(page.id, {
      extract: extracted(text, { extraction: "docler:markitdown" }),
    });
    expect((await chunksOf(page.id)).every((row) => row.page === null)).toBe(true);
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

describe("recordings (task 8.2, 8.3)", () => {
  test("a YouTube link: its captions, title and channel; chunks start at their times", async () => {
    const { user, notebook } = await setup();
    const [video] = await addUrlSources(user.id, notebook.id, [
      "https://youtu.be/abcdefghijk?t=42",
    ]);
    expect(
      await ingest(video!.id, {
        extract: (input, options) =>
          realExtract(input, { ...options, fetch: mockYouTubeFetch }),
      }),
    ).toBe("done");
    expect(await sourceRow(video!.id)).toMatchObject({
      status: "ready",
      title: "Mock lecture abcdefghijk",
      author: "Mock Channel",
      site: "YouTube",
      language: "en",
      finalUrl: "https://www.youtube.com/watch?v=abcdefghijk",
      extractionPath: "youtube:captions",
    });
    const row = (await sourceRow(video!.id))!;
    expect(row.markdown).toStartWith("[0:00] Welcome to this short lecture");
    const chunks = await chunksOf(video!.id);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]).toMatchObject({ page: null, pageLabel: null, startSeconds: 0 });
  });

  test("a long transcript: each chunk at the time its text (overlap too) starts", async () => {
    const { notebook } = await setup();
    const source = await fileSource(notebook.id, "Seminar.mp3");
    const markdown = Array.from(
      { length: 20 },
      (_, index) =>
        `[${index}:00] ${`Minute ${index} of the seminar. `.repeat(30).trim()}`,
    ).join("\n\n");
    await ingest(source.id, {
      extract: extracted(markdown, { extraction: "audio:transcript" }),
    });
    const chunks = await chunksOf(source.id);
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((row) => row.page === null && row.startSeconds !== null)).toBe(
      true,
    );
    const times = chunks.map((row) => row.startSeconds!);
    expect(times[0]).toBe(0);
    expect(times.at(-1)).toBeGreaterThan(600);
    expect(times).toEqual(times.toSorted((a, b) => a - b));
    // The times stay in the text, as the reader sees them.
    const stored = (await sourceRow(source.id))!.markdown!;
    expect(stored).toContain("[19:00] Minute 19");
    // Each chunk's time is the paragraph its text starts in, overlap included.
    for (const row of chunks) {
      const marks = [...stored.matchAll(/^\[(\d+):00\] /gm)];
      const minute = marks.findLast((mark) => mark.index <= row.startOffset)![1];
      expect(row.startSeconds).toBe(Number(minute) * 60);
    }
  });

  test("times mean something only in a transcript", async () => {
    const { user, notebook } = await setup();
    const pasted = await addTextSource(user.id, notebook.id, {
      text: `[1:00] ${article(300)}\n\n[2:00] ${article(300)}`,
    });
    expect(await ingest(pasted.id)).toBe("done");
    expect((await chunksOf(pasted.id)).every((row) => row.startSeconds === null)).toBe(
      true,
    );
  });

  test("a video's captions in the notebook's language: its sources' most common", async () => {
    const { user, notebook } = await setup();
    const db = getDb();
    for (const language of ["de-DE", "de", "en"]) {
      await db.insert(schema.source).values({
        notebookId: notebook.id,
        kind: "text",
        status: "ready",
        language,
        markdown: crypto.randomUUID(),
      });
    }
    const [video] = await addUrlSources(user.id, notebook.id, [
      "https://www.youtube.com/watch?v=abcdefghijk",
    ]);
    const [page] = await addUrlSources(user.id, notebook.id, ["https://example.com/x"]);
    const inputs: unknown[] = [];
    const record = async (input: unknown) => {
      inputs.push(input);
      return extracted(article(300))();
    };
    await ingest(video!.id, { extract: record });
    await ingest(page!.id, { extract: record });
    expect(inputs).toEqual([
      {
        kind: "url",
        url: "https://www.youtube.com/watch?v=abcdefghijk",
        language: "de",
      },
      { kind: "url", url: "https://example.com/x", language: null },
    ]);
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

  // Security review LIMITS-5: an upload that can't be converted kept its file forever.
  test("an upload that fails on its content loses its file; one refused by a busy service keeps it", async () => {
    const { notebook } = await setup();
    const damaged = await fileSource(notebook.id, "Broken.pdf");
    const busy = await fileSource(notebook.id, "Later.pdf");
    const keys = [damaged, busy].map((row) => row.fileKey!);
    expect(
      await ingest(damaged.id, {
        extract: async () => {
          throw new ExtractionError("This document couldn't be converted.");
        },
      }),
    ).toBe("failed");
    await getDb()
      .update(schema.job)
      .set({ maxAttempts: 1 })
      .where(sql`${schema.job.payload} ->> 'sourceId' = ${busy.id}`);
    expect(await ingest(busy.id, { extract: converterBusy })).toBe("failed");
    expect(await sourceRow(damaged.id)).toMatchObject({
      status: "failed",
      fileKey: null,
    });
    expect(await storage.get(keys[0]!)).toBeNull();
    expect(await sourceRow(busy.id)).toMatchObject({
      status: "failed",
      fileKey: keys[1],
    });
    expect(await storage.get(keys[1]!)).not.toBeNull();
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

  test("a model refusing the input isn't retried; a busy one is", async () => {
    // The provider's error goes to the log.
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    const { user, notebook } = await setup();
    for (const status of [400, 413, 422]) {
      // oxlint-disable-next-line no-await-in-loop -- one case after another
      const added = await addTextSource(user.id, notebook.id, { text: article(300) });
      // oxlint-disable-next-line no-await-in-loop -- as above
      const outcome = await ingest(added.id, {
        embed: async () => {
          throw providerError(status);
        },
      });
      expect(outcome).toBe("failed");
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect((await sourceRow(added.id))!.error).toBe(MESSAGES.rejected);
    }

    const second = await addTextSource(user.id, notebook.id, { text: article(300) });
    expect(
      await ingest(second.id, {
        summarize: async () => {
          throw providerError(429);
        },
      }),
    ).toBe("retrying");
    // Nothing written by the failed attempt.
    expect(await chunksOf(second.id)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(4);
  });

  test("the provider's own trouble (key, billing, model) is retried and reported", async () => {
    using _ = spyOn(console, "warn").mockImplementation(() => {});
    const { user, notebook } = await setup();
    const cases = [
      providerError(401),
      providerError(402),
      providerError(403),
      providerError(404),
      // Gemini answers an invalid key with 400.
      providerError(400, "API key not valid. Please pass a valid API key."),
    ];
    for (const thrown of cases) {
      const errors: unknown[] = [];
      // oxlint-disable-next-line no-await-in-loop -- one case after another
      const added = await addTextSource(user.id, notebook.id, { text: article(300) });
      // oxlint-disable-next-line no-await-in-loop -- as above
      await getDb()
        .update(schema.job)
        .set({ maxAttempts: 1 })
        .where(sql`${schema.job.payload} ->> 'sourceId' = ${added.id}`);
      // oxlint-disable-next-line no-await-in-loop -- as above
      const outcome = await ingest(
        added.id,
        {
          embed: async () => {
            throw thrown;
          },
        },
        errors,
      );
      // Retryable: with one attempt allowed, it fails only because none is left.
      expect(outcome).toBe("failed");
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect((await sourceRow(added.id))!.error).toBe(MESSAGES.unavailable);
      expect(errors).toHaveLength(1);
      expect((errors[0] as JobError).retryable).toBe(true);
      expect((errors[0] as JobError).cause).toBe(thrown);
    }
  });

  test("NUL bytes in the extracted text are dropped before anything is written", async () => {
    const { notebook } = await setup();
    const source = await fileSource(notebook.id, "Report.pdf");
    const body = article(300);
    expect(
      await ingest(source.id, { extract: extracted(`Start\u0000 ${body}\u0000`) }),
    ).toBe("done");
    const row = (await sourceRow(source.id))!;
    expect(row.markdown).toBe(`Start ${body}`);
    for (const stored of await chunksOf(source.id)) {
      expect(stored.text).not.toContain("\u0000");
    }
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

  test("an older job failing leaves the source to a newer one (M1 review)", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: "x" });
    // The first job failed for good, a newer one for the source is queued (the source
    // was retried), and the first one's onFailed comes late.
    await getDb()
      .update(schema.job)
      .set({ status: "failed" })
      .where(sql`${schema.job.payload} ->> 'sourceId' = ${added.id}`);
    await getDb().transaction((tx) => enqueueIngest(tx, added));
    await getDb()
      .update(schema.source)
      .set({ status: "processing" })
      .where(eq(schema.source.id, added.id));
    await createIngestJob(baseDeps).onFailed!(
      { sourceId: added.id },
      { kind: "timeout" },
    );
    expect(await sourceRow(added.id)).toMatchObject({
      status: "processing",
      error: null,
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
  test("a job for a ready source leaves it alone (a crash after the commit, a stale worker)", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: article() });
    expect(await ingest(added.id)).toBe("done");
    const first = await chunksOf(added.id);

    // The job runs again (its first run crashed before it was marked done), and this time
    // it would fail for good: the ready source keeps its state and chunks.
    await requeue(added.id);
    let called = false;
    const outcome = await ingest(added.id, {
      extract: async () => {
        called = true;
        throw new ExtractionError("This page couldn't be read.");
      },
    });
    expect(outcome).toBe("done");
    expect(called).toBe(false);
    expect(await sourceRow(added.id)).toMatchObject({ status: "ready", error: null });
    expect((await chunksOf(added.id)).map((row) => row.id)).toEqual(
      first.map((row) => row.id),
    );
  });

  test("a job for a failed source leaves it alone; marking a settled source failed doesn't", async () => {
    const { user, notebook } = await setup();
    const failed = await addTextSource(user.id, notebook.id, { text: article(300) });
    await getDb()
      .update(schema.source)
      .set({ status: "failed", error: "Broken" })
      .where(eq(schema.source.id, failed.id));
    expect(await ingest(failed.id)).toBe("done");
    expect(await sourceRow(failed.id)).toMatchObject({
      status: "failed",
      error: "Broken",
    });

    const ready = await addTextSource(user.id, notebook.id, { text: article(300) });
    await ingest(ready.id);
    await markFailed(ready.id, "Too late");
    expect(await sourceRow(ready.id)).toMatchObject({ status: "ready", error: null });
  });

  test("a stale run that finishes after the source failed writes nothing", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: article(300) });
    const outcome = await ingest(added.id, {
      extract: async (input, options) => {
        // Meanwhile another run of the job failed for good.
        await getDb()
          .update(schema.source)
          .set({ status: "failed", error: "Broken" })
          .where(eq(schema.source.id, added.id));
        return realExtract(input, options);
      },
    });
    expect(outcome).toBe("done");
    expect(await sourceRow(added.id)).toMatchObject({
      status: "failed",
      error: "Broken",
    });
    expect(await chunksOf(added.id)).toEqual([]);
  });

  test("a retry replaces the chunks: none of the old run's left", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: article() });
    expect(await ingest(added.id)).toBe("done");
    expect((await chunksOf(added.id)).length).toBeGreaterThan(1);
    // Failed later (say a refresh went wrong), then retried by the user.
    await getDb()
      .update(schema.source)
      .set({ status: "failed" })
      .where(eq(schema.source.id, added.id));
    await retrySource(user.id, added.id);
    await ingest(added.id, { extract: extracted("Short.", { extraction: "text" }) });
    expect((await chunksOf(added.id)).map((row) => row.text)).toEqual(["Short."]);
    expect((await sourceRow(added.id))!.status).toBe("ready");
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
  test("mid-job: nothing written, no error, no model calls after it", async () => {
    const { user, notebook } = await setup();
    const added = await addTextSource(user.id, notebook.id, { text: article(300) });
    // Security review LIMITS-1: removed while it's fetched or converted, nothing more is
    // spent on it (no embeddings, no summary).
    const calls: string[] = [];
    const outcome = await ingest(added.id, {
      extract: async (input, options) => {
        await removeSource(user.id, added.id, { storage });
        return realExtract(input, options);
      },
      embed: async (texts) => {
        calls.push("embed");
        return texts.map(() => []);
      },
      summarize: async () => {
        calls.push("summarize");
        return { summary: "", topics: [], questions: [] };
      },
    });
    expect(outcome).toBe("done");
    expect(calls).toEqual([]);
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
  test("a rename while the job runs stays (M1 review)", async () => {
    const { user, notebook } = await setup();
    const pasted = await addTextSource(user.id, notebook.id, {
      title: "Before",
      text: article(300),
    });
    const upload = await fileSource(notebook.id, "scan0001.pdf");
    for (const id of [pasted.id, upload.id]) {
      // oxlint-disable-next-line no-await-in-loop -- one source after another
      await ingest(id, {
        extract: async (input, options) => {
          await renameSource(user.id, id, "Renamed meanwhile");
          return id === upload.id
            ? extracted(article(300), { title: "Annual report" })()
            : realExtract(input, options);
        },
      });
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect((await sourceRow(id))!.title).toBe("Renamed meanwhile");
    }
  });

  test("a machine-made file name gives way to the document's title; a person's stays (task 6.4)", async () => {
    const { notebook } = await setup();
    const machine = await fileSource(notebook.id, "guide-definition.pdf");
    const person = await fileSource(notebook.id, "AI Act guide.pdf");
    const untitled = await fileSource(notebook.id, "OJ_L_202401689_EN_TXT.pdf");
    const title = "Guidelines on the definition of an AI system";
    await ingest(machine.id, { extract: extracted(article(300), { title }) });
    await ingest(person.id, { extract: extracted(article(301), { title }) });
    // No title of its own (or none that says anything: extract/index.ts): the name stays.
    await ingest(untitled.id, { extract: extracted(article(302), { title: null }) });
    expect((await sourceRow(machine.id))!.title).toBe(title);
    expect((await sourceRow(person.id))!.title).toBe("AI Act guide.pdf");
    expect((await sourceRow(untitled.id))!.title).toBe("OJ_L_202401689_EN_TXT.pdf");
  });

  test("a rename of a page or a machine-named file while the job runs stays too", async () => {
    const { user, notebook } = await setup();
    const [page] = await addUrlSources(user.id, notebook.id, ["https://example.com/a"]);
    const upload = await fileSource(notebook.id, "guide-definition.pdf");
    for (const id of [page!.id, upload.id]) {
      // oxlint-disable-next-line no-await-in-loop -- one source after another
      await ingest(id, {
        extract: async () => {
          await renameSource(user.id, id, "Renamed meanwhile");
          return extracted(article(300), {
            title: "The document's title",
            ...(id === page!.id
              ? { contentType: "text/html", extraction: "readability" }
              : {}),
          })();
        },
      });
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect((await sourceRow(id))!.title).toBe("Renamed meanwhile");
    }
  });

  test("machine-made file names", () => {
    for (const name of [
      "guide-definition.pdf",
      "OJ_L_202401689_EN_TXT.pdf",
      "2401.12345v2.pdf",
      "ai_act_final.docx",
      "report-2026",
    ]) {
      expect(isMachineFileName(name)).toBe(true);
    }
    for (const name of [
      "Plate tectonics.pdf",
      "Notes.pdf",
      "Elsewhere.pdf",
      "x.pdf",
      "slides.pptx",
      "Q3 report-final.pdf",
      "",
    ]) {
      expect(isMachineFileName(name)).toBe(false);
    }
  });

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
