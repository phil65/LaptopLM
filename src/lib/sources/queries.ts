import "server-only";

import { and, asc, count, eq } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/lib/db";
import { limitsEnv } from "@/lib/env";
import { enqueueIngest, summarizeWhenSettled } from "@/lib/ingest/queue";
import type { Tx } from "@/lib/jobs/queue";
import { lockNotebook, NotFoundError, requireNotebook } from "@/lib/notebooks/access";
import * as defaultStorage from "@/lib/storage";
import type { Storage } from "@/lib/storage";

// The sources panel's queries (task 1.8 calls them from server actions). Each starts with
// the owner check; adding sources holds the notebook's row, like an upload
// (src/lib/sources/files.ts), so concurrent adds can't pass the source limit.

const { source } = schema;

export class SourceNotFoundError extends NotFoundError {
  constructor() {
    super("Source not found");
    this.name = "SourceNotFoundError";
  }
}

// A refusal the UI shows as it is.
export class SourceLimitError extends Error {
  constructor(maxSources: number) {
    super(`A notebook can have at most ${maxSources} sources.`);
    this.name = "SourceLimitError";
  }
}

export type Limits = { maxSources?: number; maxUrls?: number };

function limits(options: Limits) {
  const env =
    options.maxSources === undefined || options.maxUrls === undefined
      ? limitsEnv()
      : undefined;
  return {
    maxSources: options.maxSources ?? env!.MAX_SOURCES_PER_NOTEBOOK,
    maxUrls: options.maxUrls ?? env!.MAX_URLS_PER_ADD,
  };
}

const sourceId = z.uuid();

// The source, if it is in one of the user's notebooks: missing, malformed and someone
// else's look the same.
async function requireSource(
  userId: string,
  id: string,
  db: Pick<Tx, "select"> = getDb(),
): Promise<schema.Source> {
  const parsed = sourceId.safeParse(id);
  if (!parsed.success) throw new SourceNotFoundError();
  const [row] = await db
    .select({ source })
    .from(source)
    .innerJoin(schema.notebook, eq(schema.notebook.id, source.notebookId))
    .where(and(eq(source.id, parsed.data), eq(schema.notebook.ownerId, userId)));
  if (!row) throw new SourceNotFoundError();
  return row.source;
}

export type SourceListItem = Pick<
  schema.Source,
  | "id"
  | "kind"
  | "status"
  | "title"
  | "site"
  | "error"
  | "selected"
  | "contentType"
  | "createdAt"
>;

// In the order they were added, as NotebookLM lists them.
export async function listSources(
  userId: string,
  notebookId: string,
): Promise<SourceListItem[]> {
  const notebook = await requireNotebook(userId, notebookId);
  return getDb()
    .select({
      id: source.id,
      kind: source.kind,
      status: source.status,
      title: source.title,
      site: source.site,
      error: source.error,
      selected: source.selected,
      contentType: source.contentType,
      createdAt: source.createdAt,
    })
    .from(source)
    .where(eq(source.notebookId, notebook.id))
    .orderBy(asc(source.createdAt), asc(source.id));
}

export type SourceView = Omit<schema.Source, "fileKey" | "contentHash">;

// One source for its view in the panel. The storage key stays on the server (only the
// owner-checked file route serves the file).
export async function getSource(userId: string, id: string): Promise<SourceView> {
  const { fileKey: _key, contentHash: _hash, ...rest } = await requireSource(userId, id);
  return rest;
}

const MAX_URL_LENGTH = 2048;

const httpUrl = z
  .string()
  .trim()
  .max(MAX_URL_LENGTH, `A URL can have at most ${MAX_URL_LENGTH} characters`)
  // URL parsing would percent-encode them, but the URL as entered is what's stored (and
  // Postgres refuses NUL in text).
  .regex(/^\P{Cc}*$/u, "A URL can't contain control characters")
  .pipe(z.url({ protocol: /^https?$/, message: "Enter a URL starting with http(s)://" }));

const MAX_TITLE = 200;
// About 250 pages of text: more is a document to upload.
export const MAX_TEXT_LENGTH = 500_000;

const textInput = z.object({
  title: z
    .string()
    .trim()
    .max(MAX_TITLE, `The title can have at most ${MAX_TITLE} characters`)
    .regex(/^\P{Cc}*$/u, "The title can't contain control characters")
    .optional(),
  text: z
    .string()
    .max(MAX_TEXT_LENGTH, `The text can have at most ${MAX_TEXT_LENGTH} characters`)
    // Postgres refuses NUL in text; text copied from a PDF or a terminal can hold one.
    // Nothing else is changed: the text is the user's own.
    .transform((text) => text.replaceAll("\0", ""))
    .refine((text) => text.trim() !== "", "The text can't be empty"),
});

// A URL is shown as its host and path until its page's title is known.
function pendingUrlTitle(url: string): string {
  const parsed = new URL(url);
  const title = `${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
  return [...title].slice(0, MAX_TITLE).join("");
}

// Pasted text without a title: its first line with something printable on it.
export function firstLineTitle(text: string): string {
  const line =
    text
      .split("\n", 50)
      // Control characters (tabs, and those trim() leaves) out, then trimmed; by code
      // points below, so a cut never splits a pair.
      .map((part) =>
        part
          .replaceAll(/\p{Cc}+/gu, " ")
          .replaceAll(/\s+/g, " ")
          .trim()
          .replace(/^#+\s*/, ""),
      )
      .find((part) => part !== "") ?? "";
  const points = [...line];
  if (points.length <= 80) return line || "Pasted text";
  return `${points.slice(0, 79).join("").trimEnd()}…`;
}

async function sourceCount(tx: Tx, notebookId: string): Promise<number> {
  const [row] = await tx
    .select({ count: count() })
    .from(source)
    .where(eq(source.notebookId, notebookId));
  return row?.count ?? 0;
}

// Inserts the sources and their ingest jobs, all or none, under the notebook's lock.
async function addSources(
  userId: string,
  notebookId: string,
  values: Omit<typeof source.$inferInsert, "notebookId">[],
  maxSources: number,
): Promise<schema.Source[]> {
  const notebook = await requireNotebook(userId, notebookId);
  return getDb().transaction(async (tx) => {
    // Deleted since the check above.
    if (!(await lockNotebook(tx, notebook.id, userId))) throw new NotFoundError();
    if ((await sourceCount(tx, notebook.id)) + values.length > maxSources) {
      throw new SourceLimitError(maxSources);
    }
    const rows = await tx
      .insert(source)
      .values(values.map((value) => ({ ...value, notebookId: notebook.id })))
      .returning();
    for (const row of rows) {
      // oxlint-disable-next-line no-await-in-loop -- one statement after another in the transaction
      await enqueueIngest(tx, row.id);
    }
    return rows;
  });
}

/**
 * Adds one source per URL (up to MAX_URLS_PER_ADD at once; the same URL twice counts
 * once). Throws a ZodError for invalid input (each issue's path names the URL's index),
 * SourceLimitError when they don't all fit.
 */
export async function addUrlSources(
  userId: string,
  notebookId: string,
  urls: string[],
  options: Limits = {},
): Promise<schema.Source[]> {
  const { maxSources, maxUrls } = limits(options);
  const parsed = z
    .array(httpUrl)
    .min(1, "Enter at least one URL")
    .max(maxUrls, `Add at most ${maxUrls} URLs at once`)
    .parse(urls);
  const unique = [...new Set(parsed)];
  return addSources(
    userId,
    notebookId,
    unique.map((url) => ({
      kind: "url" as const,
      status: "queued" as const,
      title: pendingUrlTitle(url),
      originalUrl: url,
    })),
    maxSources,
  );
}

/** Adds pasted text; without a title, its first line is the title. */
export async function addTextSource(
  userId: string,
  notebookId: string,
  input: z.input<typeof textInput>,
  options: Limits = {},
): Promise<schema.Source> {
  const { maxSources } = limits(options);
  const { title, text } = textInput.parse(input);
  const [row] = await addSources(
    userId,
    notebookId,
    [
      {
        kind: "text",
        status: "queued",
        title: title || firstLineTitle(text),
        // Ingestion reads it from here and stores the normalized text over it.
        markdown: text,
        contentType: "text/plain",
      },
    ],
    maxSources,
  );
  return row!;
}

/** A failed source goes back to the queue; any other state is left as it is. */
export async function retrySource(userId: string, id: string): Promise<schema.Source> {
  const existing = await requireSource(userId, id);
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .update(source)
      .set({ status: "queued", error: null })
      .where(and(eq(source.id, existing.id), eq(source.status, "failed")))
      .returning();
    if (!row) {
      const [current] = await tx.select().from(source).where(eq(source.id, existing.id));
      if (!current) throw new SourceNotFoundError();
      return current;
    }
    await enqueueIngest(tx, row.id);
    return row;
  });
}

/**
 * Removes a source: its chunks go with it (cascade), its file after the commit. A job
 * still working on it finds it gone and writes nothing. The notebook summary follows once
 * nothing else is pending.
 */
export async function removeSource(
  userId: string,
  id: string,
  options: { storage?: Storage } = {},
): Promise<void> {
  const storage = options.storage ?? defaultStorage;
  const existing = await requireSource(userId, id);
  const fileKey = await getDb().transaction(async (tx) => {
    if (!(await lockNotebook(tx, existing.notebookId, userId))) {
      throw new SourceNotFoundError();
    }
    const [deleted] = await tx
      .delete(source)
      .where(eq(source.id, existing.id))
      .returning({ fileKey: source.fileKey });
    if (!deleted) throw new SourceNotFoundError();
    await summarizeWhenSettled(tx, existing.notebookId);
    return deleted.fileKey;
  });
  if (fileKey) await removeFile(storage, fileKey);
}

// After the commit, so a rollback never loses a file its row still names. A file that
// can't be removed is only logged: the source is gone either way.
export async function removeFile(storage: Storage, key: string): Promise<void> {
  try {
    await storage.remove(key);
  } catch (error) {
    console.error("Could not remove a source's file:", error);
  }
}

/** The checkbox: only selected sources are searched. */
export async function setSourceSelected(
  userId: string,
  id: string,
  selected: boolean,
): Promise<void> {
  const existing = await requireSource(userId, id);
  await getDb().update(source).set({ selected }).where(eq(source.id, existing.id));
}

/** "Select all" (or none): every source of the notebook. */
export async function setAllSourcesSelected(
  userId: string,
  notebookId: string,
  selected = true,
): Promise<void> {
  const notebook = await requireNotebook(userId, notebookId);
  await getDb()
    .update(source)
    .set({ selected })
    .where(eq(source.notebookId, notebook.id));
}
