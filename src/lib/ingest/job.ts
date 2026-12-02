import "server-only";

import { createHash } from "node:crypto";

import { and, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";

import { embedDocuments } from "@/lib/ai";
import { getDb, schema, type Db } from "@/lib/db";
import { payloadField, type Tx } from "@/lib/jobs/queue";
import { defineJob, JobError, type JobFailure } from "@/lib/jobs/registry";
import { lockNotebook } from "@/lib/notebooks/access";
import { removeUnreferencedFiles } from "@/lib/sources/queries";
import * as defaultStorage from "@/lib/storage";
import type { Storage } from "@/lib/storage";

import { chunk } from "./chunk";
import {
  extract as defaultExtract,
  ExtractionError,
  type ExtractInput,
  type Extraction,
  type ExtractionMeta,
} from "./extract";
import { cleanText, MAX_TITLE } from "./extract/meta";
import { normalizeText } from "./extract/text";
import { hostOf } from "./extract/url";
import { modelFailure, UNAVAILABLE } from "./model-failure";
import { INGEST, summarizeWhenSettled } from "./queue";
import { labelFor } from "./page-labels";
import { youtubeVideoId } from "@/lib/youtube";

import { pageAt, pageMap } from "./pages";
import { TIMED_EXTRACTIONS, timeMarks } from "./transcript";
import {
  summarize as defaultSummarize,
  type SourceSummary,
  type SummaryInput,
} from "./summarize";

// The ingestion job (the spec's Ingestion section): a source's Markdown, chunks,
// embeddings, summary. Idempotent: a retry (or a job that ran twice) replaces what an
// earlier run wrote, in one transaction, so nothing is ever half there or doubled. A
// source removed meanwhile is simply done.
//
// Notes (src/lib/notes) are sources too, indexed again on every save, so they cost less:
// their text is taken as it is (no extraction), an empty note is ready without chunks,
// and they get no summary (a model call per save; the notebook summary leaves them out,
// see summarizedSource) and no duplicate check (a note that repeats a source is the user's
// choice, and failing it would hide the note from the chat).

// docler's 5 minutes for a large PDF, then the embeddings and the summary.
export const INGEST_TIMEOUT_MS = 15 * 60_000;

export const MESSAGES = {
  missingFile: "The uploaded file is missing. Remove the source and upload it again.",
  missingUrl: "This source has no URL.",
  noText: "This source has no text.",
  embedBusy: "Indexing this source failed, try again.",
  summaryBusy: "Summarizing this source failed, try again.",
  rejected: "This source couldn't be processed.",
  unavailable: UNAVAILABLE,
  timeout: "Processing this source took too long, try again.",
  interrupted: "Processing this source was interrupted, try again.",
  unexpected: "Something went wrong while processing this source, try again.",
} as const;

export function duplicateMessage(title: string): string {
  return `This notebook already has a source with the same content ("${title}").`;
}

// Rows per INSERT: 100 chunks with their 768 dimensions are well within one statement.
const INSERT_BATCH = 100;

export type IngestDeps = {
  extract?: (
    input: ExtractInput,
    options: { signal?: AbortSignal },
  ) => Promise<Extraction>;
  embed?: (
    texts: string[],
    options: { abortSignal?: AbortSignal },
  ) => Promise<number[][]>;
  summarize?: (
    input: SummaryInput,
    options: { signal?: AbortSignal },
  ) => Promise<SourceSummary>;
  storage?: Storage;
};

const { source, chunk: chunkTable, job } = schema;

// The one extraction whose Markdown carries page-break markers (./pages.ts).
const PAGED_EXTRACTION = "docler:docling";

// A note's text as it is indexed: its own, so only normalized.
function noteExtraction(row: Source): Extraction {
  return {
    markdown: normalizeText(row.markdown ?? ""),
    meta: {
      title: null,
      author: null,
      site: null,
      publishedAt: null,
      language: null,
      contentType: "text/markdown",
      pageCount: null,
      extraction: "note",
      finalUrl: null,
    },
  };
}

// A source a job still has to settle.
const PENDING: schema.Source["status"][] = ["queued", "processing"];
type Source = schema.Source;

export function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// File names that say nothing about the file: a scanner's, a camera's, a download's.
const GENERIC_FILE_TITLE =
  /^(?:untitled(?: file| document)?|new document|document|doc|file|source|scan(?:ned)?|image|img|photo|picture|download|unknown|page)(?:[\s_-]*\(?\d*\)?)?(?:\.[a-z0-9]{2,5})?$/i;

export function isGenericFileTitle(title: string): boolean {
  return title.trim() === "" || GENERIC_FILE_TITLE.test(title.trim());
}

// A URL without a title of its own is shown as its host and path.
export function urlTitle(url: string): string {
  try {
    const parsed = new URL(url);
    let path = parsed.pathname.replace(/\/+$/, "");
    try {
      path = decodeURIComponent(path);
    } catch {
      // Not valid percent-encoding: shown as it is.
    }
    return cleanText(`${hostOf(url) ?? parsed.host}${path}`, MAX_TITLE) ?? url;
  } catch {
    return cleanText(url, MAX_TITLE) ?? "Untitled page";
  }
}

// A file name a person wrote reads as a title ("Plate tectonics.pdf", "Notes.pdf"); one
// a system made doesn't ("guide-definition.pdf", "OJ_L_202401689_EN_TXT.pdf",
// "2401.12345v2.pdf"): no spaces, and words joined by - or _, or a long number.
export function isMachineFileName(title: string): boolean {
  const stem = title.trim().replace(/\.[a-z0-9]{2,5}$/i, "");
  if (stem === "" || /\s/.test(stem)) return false;
  return /[-_]/.test(stem) || /\d{4,}/.test(stem);
}

// The owner's decision: an upload keeps its file name (what the user knows it by) unless
// that is generic or machine-made (task 6.4), when the document's own title (a PDF's
// metadata, else its first heading: extract/index.ts) reads better; a page gets its own
// title; pasted text keeps the user's.
export function titleFor(
  row: Pick<Source, "kind" | "title" | "originalUrl">,
  meta: ExtractionMeta,
): string {
  switch (row.kind) {
    case "file":
      return meta.title && (isGenericFileTitle(row.title) || isMachineFileName(row.title))
        ? meta.title
        : row.title;
    case "url":
      return meta.title ?? urlTitle(meta.finalUrl ?? row.originalUrl ?? "");
    default:
      return row.title;
  }
}

// The notebook's language, for a video's captions: the most common primary language of
// its other sources that are ready (notes and pasted text say none). Null without any.
export async function notebookLanguage(
  db: Db,
  row: Pick<Source, "id" | "notebookId">,
): Promise<string | null> {
  const rows = await db
    .select({ language: source.language })
    .from(source)
    .where(
      and(
        eq(source.notebookId, row.notebookId),
        ne(source.id, row.id),
        eq(source.status, "ready"),
      ),
    );
  const counts = new Map<string, number>();
  for (const { language } of rows) {
    const primary = language?.toLowerCase().split("-", 1)[0];
    if (primary) counts.set(primary, (counts.get(primary) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [language, count] of counts) {
    if (best === null || count > counts.get(best)!) best = language;
  }
  return best;
}

async function inputOf(row: Source, storage: Storage): Promise<ExtractInput> {
  switch (row.kind) {
    case "file": {
      const file = row.fileKey ? await storage.get(row.fileKey) : null;
      if (!file) throw new ExtractionError(MESSAGES.missingFile);
      const bytes = new Uint8Array(await new Response(file.stream).arrayBuffer());
      return { kind: "file", bytes, contentType: row.contentType ?? file.contentType };
    }
    case "url":
      if (!row.originalUrl) throw new ExtractionError(MESSAGES.missingUrl);
      return {
        kind: "url",
        url: row.originalUrl,
        // Only a video's captions come in languages to choose from.
        language:
          youtubeVideoId(row.originalUrl) === null
            ? null
            : await notebookLanguage(getDb(), row),
      };
    case "text":
    case "note":
      return { kind: "text", text: row.markdown ?? "" };
  }
}

// Another of the notebook's sources with the same text, unless it failed (a failed one
// holds no content, and a retry of it must not count as its own duplicate).
async function duplicateOf(
  db: Db | Tx,
  row: Pick<Source, "id" | "notebookId">,
  hash: string,
): Promise<string | null> {
  const [found] = await db
    .select({ title: source.title })
    .from(source)
    .where(
      and(
        eq(source.notebookId, row.notebookId),
        ne(source.id, row.id),
        eq(source.contentHash, hash),
        ne(source.status, "failed"),
        ne(source.kind, "note"),
      ),
    )
    .limit(1);
  return found?.title ?? null;
}

/** What the user sees when a source's job failed for good. */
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

/**
 * Marks a source failed (and maybe queues the notebook summary); gone, or with an ingest
 * job still queued or running (a retry's, which settles it): nothing. Under the notebook's
 * lock, which a retry takes too: one that comes first is seen here.
 */
export async function markFailed(sourceId: string, message: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    const [row] = await tx
      .select({ notebookId: source.notebookId, kind: source.kind })
      .from(source)
      .where(eq(source.id, sourceId));
    if (!row || !(await lockNotebook(tx, row.notebookId))) return;
    const [live] = await tx
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          eq(job.type, INGEST),
          inArray(job.status, ["queued", "running"]),
          eq(payloadField("sourceId"), sourceId),
        ),
      )
      .limit(1);
    if (live) return;
    const updated = await tx
      .update(source)
      .set({ status: "failed", error: message })
      .where(and(eq(source.id, sourceId), inArray(source.status, PENDING)))
      .returning({ id: source.id });
    if (updated.length > 0 && row.kind !== "note") {
      await summarizeWhenSettled(tx, row.notebookId);
    }
  });
}

/**
 * Removes the stored file of an upload that failed for good on its content (damaged,
 * password-protected, no text, too slow to convert): a retry can't do better with the
 * same bytes, and the file would only take up the disk (security review LIMITS-5). Not
 * after a refusal of the budget or a busy service, which a retry later can get past.
 * The source keeps its row and its error; a retry says the file is missing.
 */
export async function dropFailedFile(sourceId: string, storage: Storage): Promise<void> {
  const key = await getDb().transaction(async (tx) => {
    const [row] = await tx
      .select({ notebookId: source.notebookId })
      .from(source)
      .where(eq(source.id, sourceId));
    if (!row || !(await lockNotebook(tx, row.notebookId))) return null;
    // Under the notebook's lock, which a retry takes too: a source queued again keeps it.
    const [failed] = await tx
      .select({ key: source.fileKey })
      .from(source)
      .where(and(eq(source.id, sourceId), eq(source.status, "failed")));
    if (!failed?.key) return null;
    await tx.update(source).set({ fileKey: null }).where(eq(source.id, sourceId));
    return failed.key;
  });
  // After the commit, and only if no other source (a copy's) still names it.
  if (key) await removeUnreferencedFiles(storage, [key]);
}

/** Whether the failure is the content's own, which a retry with the same bytes repeats. */
export function failedOnContent(failure: JobFailure): boolean {
  return (
    failure.kind === "error" &&
    failure.error instanceof ExtractionError &&
    !failure.error.retryable
  );
}

type Written = "written" | "gone" | { duplicate: string };

async function stillPending(db: Db, sourceId: string): Promise<boolean> {
  const [row] = await db
    .select({ status: source.status })
    .from(source)
    .where(eq(source.id, sourceId));
  return row !== undefined && PENDING.includes(row.status);
}

export function createIngestJob(deps: IngestDeps = {}) {
  const extract = deps.extract ?? defaultExtract;
  const embed = deps.embed ?? embedDocuments;
  const summarize = deps.summarize ?? defaultSummarize;
  const storage = deps.storage ?? defaultStorage;

  return defineJob({
    type: INGEST,
    payload: z.object({ sourceId: z.uuid() }),
    timeoutMs: INGEST_TIMEOUT_MS,

    async run({ sourceId }, { signal }) {
      const db = getDb();
      // Only a pending source: one that is ready or failed was settled by another run of
      // this job (it crashed after its commit, or a stale worker comes back late), and a
      // retry by the user queues it first.
      const [row] = await db
        .update(source)
        .set({ status: "processing", error: null })
        .where(and(eq(source.id, sourceId), inArray(source.status, PENDING)))
        .returning();
      // Removed or settled before the job ran: nothing to do.
      if (!row) return;

      const startedAt = new Date();
      const isNote = row.kind === "note";
      const extraction = isNote
        ? noteExtraction(row)
        : await extract(await inputOf(row, storage), { signal });
      // Removed (or settled by another run) while it was fetched or converted: nothing
      // more is spent on it, no embeddings, no summary (security review LIMITS-1).
      if (!isNote && !(await stillPending(db, sourceId))) return;
      // Postgres refuses NUL in text; a document or page can hold one.
      const markdown = extraction.markdown.replaceAll("\0", "");
      // Page markers are docling's (PDFs). Anywhere else (a page, a note, pasted text, a
      // DOCX) the same text is the source's own: kept, and no page numbers made of it.
      // A transcript's times (a video's, an audio file's) stay in its text and are read
      // back as marks where pages would be. A chunk's time is where its text starts,
      // overlap included (unlike a page, which is where its own text starts): a video
      // opened there plays the whole passage, a little early rather than too late.
      const timed = TIMED_EXTRACTIONS.has(extraction.meta.extraction);
      const { text, pages } =
        extraction.meta.extraction === PAGED_EXTRACTION
          ? pageMap(markdown)
          : { text: markdown, pages: timed ? timeMarks(markdown) : [] };
      const hash = contentHash(text);
      // Early, so a duplicate isn't embedded first; the check that counts is the one in
      // the transaction below.
      const early = isNote ? null : await duplicateOf(db, row, hash);
      if (early !== null)
        throw new JobError(duplicateMessage(early), { retryable: false });

      const pieces = chunk(text, pages);
      if (pieces.length === 0 && !isNote) throw new ExtractionError(MESSAGES.noText);
      const { meta } = extraction;
      const title = titleFor(row, meta);

      // Both at once; the first failure stops the other.
      const sibling = new AbortController();
      const both = AbortSignal.any([signal, sibling.signal]);
      const settle = <T>(promise: Promise<T>, busy: string) =>
        promise.catch((error: unknown) => {
          // Stopped because the other one failed: that one's error is the job's.
          if (sibling.signal.aborted) throw error;
          sibling.abort();
          throw modelFailure(error, { busy, rejected: MESSAGES.rejected }, signal);
        });
      const [embeddings, summary] = await Promise.all([
        pieces.length === 0
          ? []
          : settle(
              embed(
                pieces.map((piece) => piece.text),
                { abortSignal: both },
              ),
              MESSAGES.embedBusy,
            ),
        isNote
          ? null
          : settle(
              summarize(
                { text, title, site: meta.site, author: meta.author },
                { signal: both },
              ),
              MESSAGES.summaryBusy,
            ),
      ]);
      if (embeddings.length !== pieces.length) {
        throw new Error(
          `Got ${embeddings.length} embeddings for ${pieces.length} chunks`,
        );
      }
      // A lost lease or a shutdown while the models ran: another run writes instead.
      signal.throwIfAborted();

      const written = await db.transaction(async (tx): Promise<Written> => {
        if (!(await lockNotebook(tx, row.notebookId))) return "gone";
        const [locked] = await tx
          .select({
            status: source.status,
            title: source.title,
            markdown: source.markdown,
          })
          .from(source)
          .where(eq(source.id, sourceId))
          .for("update");
        // Removed, or settled meanwhile by another run: that one's outcome stands.
        if (!locked || !PENDING.includes(locked.status)) return "gone";
        // A note saved again while this ran: the save queued another job (this one was
        // running, so the queued-only dedupe let it), which indexes the new text. Writing
        // the old text here would settle the source, and that job would find nothing to do.
        if (isNote && locked.markdown !== row.markdown) return "gone";
        // Under the notebook's lock: two identical sources finishing at once see each
        // other.
        const duplicate = isNote ? null : await duplicateOf(tx, row, hash);
        if (duplicate !== null) return { duplicate };

        await tx.delete(chunkTable).where(eq(chunkTable.sourceId, sourceId));
        const rows = pieces.map((piece, position) => ({
          sourceId,
          notebookId: row.notebookId,
          position,
          text: piece.text,
          embedding: embeddings[position]!,
          startOffset: piece.start,
          endOffset: piece.end,
          page: timed ? null : piece.page,
          pageLabel: timed ? null : labelFor(extraction.pageLabels ?? null, piece.page),
          endPage: timed ? null : piece.endPage,
          endPageLabel: timed
            ? null
            : labelFor(extraction.pageLabels ?? null, piece.endPage),
          startSeconds: timed ? pageAt(pages, piece.start) : null,
        }));
        for (let start = 0; start < rows.length; start += INSERT_BATCH) {
          // oxlint-disable-next-line no-await-in-loop -- one statement after another in the transaction
          await tx.insert(chunkTable).values(rows.slice(start, start + INSERT_BATCH));
        }
        await tx
          .update(source)
          .set({
            status: "ready",
            error: null,
            // A rename while the job ran stays, whatever it looks like.
            title: locked.title === row.title ? title : locked.title,
            finalUrl: meta.finalUrl,
            site: meta.site,
            author: meta.author,
            publishedDate: meta.publishedAt,
            language: meta.language,
            fetchedAt: row.kind === "url" ? startedAt : null,
            // An upload's type was sniffed when it was stored; it stays.
            contentType:
              row.kind === "file"
                ? (row.contentType ?? meta.contentType)
                : meta.contentType,
            // Pasted text's size is its own; a file's was measured when it was stored.
            size:
              row.kind === "text" || row.kind === "note"
                ? new TextEncoder().encode(text).length
                : row.size,
            pageCount: meta.pageCount,
            contentHash: hash,
            extractionPath: meta.extraction,
            markdown: text,
            summary: summary?.summary ?? null,
            topics: summary?.topics ?? [],
            suggestedQuestions: summary?.questions ?? [],
          })
          .where(eq(source.id, sourceId));
        if (!isNote) await summarizeWhenSettled(tx, row.notebookId);
        return "written";
      });
      if (typeof written === "object") {
        throw new JobError(duplicateMessage(written.duplicate), { retryable: false });
      }
    },

    async onFailed({ sourceId }, failure) {
      await markFailed(sourceId, failureMessage(failure));
      if (failedOnContent(failure)) await dropFailedFile(sourceId, storage);
    },
  });
}

export const ingestJob = createIngestJob();
