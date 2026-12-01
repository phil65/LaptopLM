import "server-only";

import { createHash } from "node:crypto";

import { APICallError, RetryError } from "ai";
import { and, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";

import { embedDocuments } from "@/lib/ai";
import { getDb, schema, type Db } from "@/lib/db";
import type { Tx } from "@/lib/jobs/queue";
import { defineJob, JobError, type JobFailure } from "@/lib/jobs/registry";
import { lockNotebook } from "@/lib/notebooks/access";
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
import { hostOf } from "./extract/url";
import { INGEST, summarizeWhenSettled } from "./queue";
import { labelFor } from "./page-labels";
import { pageMap } from "./pages";
import {
  summarize as defaultSummarize,
  type SourceSummary,
  type SummaryInput,
} from "./summarize";

// The ingestion job (the spec's Ingestion section): a source's Markdown, chunks,
// embeddings, summary. Idempotent: a retry (or a job that ran twice) replaces what an
// earlier run wrote, in one transaction, so nothing is ever half there or doubled. A
// source removed meanwhile is simply done.

// docler's 5 minutes for a large PDF, then the embeddings and the summary.
export const INGEST_TIMEOUT_MS = 15 * 60_000;

export const MESSAGES = {
  missingFile: "The uploaded file is missing. Remove the source and upload it again.",
  missingUrl: "This source has no URL.",
  noText: "This source has no text.",
  embedBusy: "Indexing this source failed, try again.",
  summaryBusy: "Summarizing this source failed, try again.",
  rejected: "This source couldn't be processed.",
  unavailable: "The AI service is unavailable right now, try again later.",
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

const { source, chunk: chunkTable } = schema;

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

// The owner's decision: an upload keeps its file name (what the user knows it by) unless
// that is generic; a page gets its own title; pasted text keeps the user's.
export function titleFor(
  row: Pick<Source, "kind" | "title" | "originalUrl">,
  meta: ExtractionMeta,
): string {
  switch (row.kind) {
    case "file":
      return isGenericFileTitle(row.title) && meta.title ? meta.title : row.title;
    case "url":
      return meta.title ?? urlTitle(meta.finalUrl ?? row.originalUrl ?? "");
    default:
      return row.title;
  }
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
      return { kind: "url", url: row.originalUrl };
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
      ),
    )
    .limit(1);
  return found?.title ?? null;
}

// Rejections of the request itself, the input's fault: the same source fails again.
const INPUT_REJECTED = new Set([400, 413, 422]);
// Gemini answers an invalid API key with 400, not 401.
const KEY_PROBLEM = /api[ _-]?key/i;

// A model call that failed: the provider's words stay in the log (they name models,
// quotas, request IDs). A request refused for its input (400, 413, 422) fails the same way
// again. The provider's other refusals (a key, billing, a model ID: 401, 402, 403, 404)
// are no fault of the source: retried, and reported, since someone has to fix them. Rate
// limits, server errors and invalid answers may pass on the next attempt. An abort is
// the job's own (shutdown, timeout, lost lease) and goes up as it is.
function modelFailure(error: unknown, busy: string, signal: AbortSignal): unknown {
  if (signal.aborted || error instanceof JobError) return error;
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  console.warn(`Ingestion: a model call failed (${busy})`, cause);
  if (APICallError.isInstance(cause) && cause.statusCode !== undefined) {
    const status = cause.statusCode;
    const aboutKey = KEY_PROBLEM.test(`${cause.message} ${cause.responseBody ?? ""}`);
    if (INPUT_REJECTED.has(status) && !aboutKey) {
      return new JobError(MESSAGES.rejected, { retryable: false, cause });
    }
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return new JobError(MESSAGES.unavailable, { retryable: true, report: true, cause });
    }
  }
  return new JobError(busy, { retryable: true, cause });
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

/** Marks a source failed (and maybe queues the notebook summary); gone: nothing. */
export async function markFailed(sourceId: string, message: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    const [row] = await tx
      .select({ notebookId: source.notebookId })
      .from(source)
      .where(eq(source.id, sourceId));
    if (!row || !(await lockNotebook(tx, row.notebookId))) return;
    const updated = await tx
      .update(source)
      .set({ status: "failed", error: message })
      .where(and(eq(source.id, sourceId), inArray(source.status, PENDING)))
      .returning({ id: source.id });
    if (updated.length > 0) await summarizeWhenSettled(tx, row.notebookId);
  });
}

type Written = "written" | "gone" | { duplicate: string };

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
      const extraction = await extract(await inputOf(row, storage), { signal });
      // Postgres refuses NUL in text; a document or page can hold one.
      const { text, pages } = pageMap(extraction.markdown.replaceAll("\0", ""));
      const hash = contentHash(text);
      // Early, so a duplicate isn't embedded first; the check that counts is the one in
      // the transaction below.
      const early = await duplicateOf(db, row, hash);
      if (early !== null)
        throw new JobError(duplicateMessage(early), { retryable: false });

      const pieces = chunk(text, pages);
      if (pieces.length === 0) throw new ExtractionError(MESSAGES.noText);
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
          throw modelFailure(error, busy, signal);
        });
      const [embeddings, summary] = await Promise.all([
        settle(
          embed(
            pieces.map((piece) => piece.text),
            { abortSignal: both },
          ),
          MESSAGES.embedBusy,
        ),
        settle(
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
          .select({ status: source.status })
          .from(source)
          .where(eq(source.id, sourceId))
          .for("update");
        // Removed, or settled meanwhile by another run: that one's outcome stands.
        if (!locked || !PENDING.includes(locked.status)) return "gone";
        // Under the notebook's lock: two identical sources finishing at once see each
        // other.
        const duplicate = await duplicateOf(tx, row, hash);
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
          page: piece.page,
          pageLabel: labelFor(extraction.pageLabels ?? null, piece.page),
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
            title,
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
            summary: summary.summary,
            topics: summary.topics,
            suggestedQuestions: summary.questions,
          })
          .where(eq(source.id, sourceId));
        await summarizeWhenSettled(tx, row.notebookId);
        return "written";
      });
      if (typeof written === "object") {
        throw new JobError(duplicateMessage(written.duplicate), { retryable: false });
      }
    },

    async onFailed({ sourceId }, failure) {
      await markFailed(sourceId, failureMessage(failure));
    },
  });
}

export const ingestJob = createIngestJob();
