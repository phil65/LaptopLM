import "server-only";

import { and, asc, count, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/lib/db";
import { limitsEnv } from "@/lib/env";
import { isLocalHost } from "@/lib/fetch/address";
import { enqueueIngest, summarizeWhenSettled } from "@/lib/ingest/queue";
import type { Tx } from "@/lib/jobs/queue";
import {
  lockNotebook,
  NotFoundError,
  parseNotebookId,
  readableBy,
  requireNotebook,
} from "@/lib/notebooks/access";
import * as defaultStorage from "@/lib/storage";
import type { Storage } from "@/lib/storage";
import {
  admitAiRequest,
  quotasFor,
  userTier,
  withSignInHint,
  type AdmitOptions,
  type Tier,
} from "@/lib/usage/limits";

import { PRIVATE_ADDRESS } from "./errors";
import { INVISIBLE } from "./files";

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
  constructor(maxSources: number, tier: Tier = "user") {
    super(withSignInHint(`A notebook can have at most ${maxSources} sources.`, tier));
    this.name = "SourceLimitError";
  }
}

export type Limits = {
  maxSources?: number;
  maxUrls?: number;
  // The rate limit's and the budget's values; the settings otherwise.
  admit?: AdmitOptions;
};

// The user's: guests' notebooks hold fewer sources (src/lib/usage/limits.ts).
async function limits(userId: string, options: Limits) {
  const tier = await userTier(userId);
  return {
    tier,
    maxSources: options.maxSources ?? quotasFor(tier).maxSourcesPerNotebook,
    maxUrls: options.maxUrls ?? limitsEnv().MAX_URLS_PER_ADD,
    admit: options.admit,
  };
}

const sourceId = z.uuid();

// The source, if it is in one of the user's notebooks (or, `readable`, in an example):
// missing, malformed and someone else's look the same.
async function requireSource(
  userId: string,
  id: string,
  db: Pick<Tx, "select"> = getDb(),
  readable = false,
): Promise<schema.Source> {
  const parsed = sourceId.safeParse(id);
  if (!parsed.success) throw new SourceNotFoundError();
  const [row] = await db
    .select({ source })
    .from(source)
    .innerJoin(schema.notebook, eq(schema.notebook.id, source.notebookId))
    .where(
      and(
        eq(source.id, parsed.data),
        readable ? readableBy(userId) : eq(schema.notebook.ownerId, userId),
      ),
    );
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
  | "note"
  | "selected"
  | "contentType"
  | "originalUrl"
  | "createdAt"
>;

// In the order they were added, as NotebookLM lists them. Notes, which are sources too,
// are listed as notes (selectNotes).
function selectSources(db: Pick<Tx, "select">, notebookId: string) {
  return db
    .select({
      id: source.id,
      kind: source.kind,
      status: source.status,
      title: source.title,
      site: source.site,
      error: source.error,
      note: source.note,
      selected: source.selected,
      contentType: source.contentType,
      // The icon: a YouTube link is a video from the start.
      originalUrl: source.originalUrl,
      createdAt: source.createdAt,
    })
    .from(source)
    .where(and(eq(source.notebookId, notebookId), ne(source.kind, "note")))
    .orderBy(asc(source.createdAt), asc(source.id));
}

export type NoteListItem = Pick<
  schema.Note,
  "id" | "kind" | "studioType" | "title" | "status" | "sourceId"
> & {
  // Its source's: whether it's indexed (and searched), and the checkbox. Null while a
  // studio note is still being written (it has no source yet).
  indexStatus: schema.Source["status"] | null;
  error: string | null;
  selected: boolean | null;
};

// The notes in the panel, in the order they were made, with their sources' state.
function selectNotes(
  db: Pick<Tx, "select">,
  notebookId: string,
): Promise<NoteListItem[]> {
  const { note } = schema;
  return db
    .select({
      id: note.id,
      kind: note.kind,
      studioType: note.studioType,
      title: note.title,
      status: note.status,
      sourceId: note.sourceId,
      indexStatus: source.status,
      error: source.error,
      selected: source.selected,
    })
    .from(note)
    .leftJoin(source, eq(source.id, note.sourceId))
    .where(eq(note.notebookId, notebookId))
    .orderBy(asc(note.createdAt), asc(note.id));
}

export async function listSources(
  userId: string,
  notebookId: string,
): Promise<SourceListItem[]> {
  const notebook = await requireNotebook(userId, notebookId);
  return selectSources(getDb(), notebook.id);
}

export type SourcesPanel = {
  notebook: Pick<schema.Notebook, "summary" | "summaryStatus" | "suggestedQuestions">;
  sources: Omit<SourceListItem, "createdAt">[];
  notes: NoteListItem[];
};

// What the sources panel and the chat column poll for: the sources, the notes and the
// notebook's summary, which follows the sources. Without dates, so the page's first copy
// (a server component's props) and the polled one (JSON) are the same.
export async function sourcesPanel(
  userId: string,
  notebookId: string,
): Promise<SourcesPanel> {
  const id = parseNotebookId(notebookId);
  // One snapshot for both: read one after the other, a source that became ready in
  // between would show next to the summary status from before (none, where its
  // transaction set pending), and the panel would stop polling with no summary coming.
  return getDb().transaction(
    async (tx) => {
      const [row] = await tx
        .select({
          ownerId: schema.notebook.ownerId,
          summary: schema.notebook.summary,
          summaryStatus: schema.notebook.summaryStatus,
          suggestedQuestions: schema.notebook.suggestedQuestions,
        })
        .from(schema.notebook)
        // Read only: the user's notebook or an example.
        .where(and(eq(schema.notebook.id, id), readableBy(userId)));
      if (!row) throw new NotFoundError();
      const { ownerId, ...notebook } = row;
      const sources = await selectSources(tx, id);
      const notes = await selectNotes(tx, id);
      // An example's visitors can't retry or remove a failed source: it's the seed's
      // business (it reports them), not theirs to see.
      const shown =
        ownerId === userId ? sources : sources.filter((item) => item.status !== "failed");
      return {
        notebook,
        sources: shown.map(({ createdAt: _createdAt, ...item }) => item),
        notes,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export type SourceView = Omit<schema.Source, "fileKey" | "contentHash">;

// One source for its view in the panel (an example's too). The storage key stays on the
// server (only the checked file route serves the file).
export async function getSource(userId: string, id: string): Promise<SourceView> {
  const {
    fileKey: _key,
    contentHash: _hash,
    ...rest
  } = await requireSource(userId, id, getDb(), true);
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
  .pipe(z.url({ protocol: /^https?$/, message: "Enter a URL starting with http(s)://" }))
  // The fetch refuses them (src/lib/fetch/guarded.ts): a password would be stored and
  // shown, and `https://trusted.org@evil.example` names another host than it seems to.
  .refine((url) => {
    // Also called after the URL check failed: that one's issue then stands alone.
    if (!URL.canParse(url)) return true;
    const parsed = new URL(url);
    return parsed.username === "" && parsed.password === "";
  }, "A URL can't contain a user name or password")
  // Said at once: the fetch would refuse it anyway (a name that resolves there is
  // refused by the fetch, with the same words).
  .refine(
    (url) => !(URL.canParse(url) && isLocalHost(new URL(url).hostname)),
    PRIVATE_ADDRESS,
  );

const MAX_TITLE = 200;
const MAX_NOTE = 1000;

// A title the user typed, on one line. Bidi controls and invisible characters go, as from
// a file name (titleFromFilename): they could reorder the download name ("invoice‮fdp.exe")
// or make a title that looks empty.
export function displayTitle(title: string): string {
  return title.replaceAll(INVISIBLE, " ").replaceAll(/\s+/gu, " ").trim();
}

const sourceTitle = z
  .string()
  .regex(/^\P{Cc}*$/u, "The title can't contain control characters")
  .transform(displayTitle)
  .pipe(
    z
      .string()
      .min(1, "The title can't be empty")
      .max(MAX_TITLE, `The title can have at most ${MAX_TITLE} characters`),
  );

// The user's own remark, a line or a few: line breaks stay, other control characters
// (NUL, which Postgres refuses) don't. Empty clears it.
const sourceNote = z
  .string()
  .max(MAX_NOTE, `The note can have at most ${MAX_NOTE} characters`)
  .transform((note) =>
    note
      .replaceAll("\r\n", "\n")
      .replaceAll(/[^\P{Cc}\n\t]/gu, "")
      .trim(),
  )
  .transform((note) => note || null);

// About 250 pages of text: more is a document to upload.
export const MAX_TEXT_LENGTH = 500_000;

const textInput = z.object({
  title: z
    .string()
    .regex(/^\P{Cc}*$/u, "The title can't contain control characters")
    .transform(displayTitle)
    .pipe(z.string().max(MAX_TITLE, `The title can have at most ${MAX_TITLE} characters`))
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
      // Control characters (tabs, and those trim() leaves), bidi controls and invisible
      // characters out, then trimmed; by code points below, so a cut never splits a pair.
      .map((part) =>
        part
          .replaceAll(INVISIBLE, " ")
          .replaceAll(/\s+/g, " ")
          .trim()
          .replace(/^#+\s*/, ""),
      )
      .find((part) => part !== "") ?? "";
  const points = [...line];
  if (points.length <= 80) return line || "Pasted text";
  return `${points.slice(0, 79).join("").trimEnd()}…`;
}

// Notes don't count: they have their own limit (src/lib/notes/queries.ts).
async function sourceCount(tx: Tx, notebookId: string): Promise<number> {
  const [row] = await tx
    .select({ count: count() })
    .from(source)
    .where(and(eq(source.notebookId, notebookId), ne(source.kind, "note")));
  return row?.count ?? 0;
}

// Inserts the sources and their ingest jobs, all or none, under the notebook's lock.
async function addSources(
  userId: string,
  notebookId: string,
  values: Omit<typeof source.$inferInsert, "notebookId">[],
  { maxSources, tier, admit }: { maxSources: number; tier: Tier; admit?: AdmitOptions },
): Promise<schema.Source[]> {
  const notebook = await requireNotebook(userId, notebookId);
  // Ingesting is model calls: the user's rate and today's budget first (a LimitError).
  await admitAiRequest(userId, "sources", { tier, ...admit });
  return getDb().transaction(async (tx) => {
    // Deleted since the check above.
    if (!(await lockNotebook(tx, notebook.id, userId))) throw new NotFoundError();
    if ((await sourceCount(tx, notebook.id)) + values.length > maxSources) {
      throw new SourceLimitError(maxSources, tier);
    }
    const rows = await tx
      .insert(source)
      .values(values.map((value) => ({ ...value, notebookId: notebook.id })))
      .returning();
    for (const row of rows) {
      // oxlint-disable-next-line no-await-in-loop -- one statement after another in the transaction
      await enqueueIngest(tx, row);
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
  const { maxSources, maxUrls, tier, admit } = await limits(userId, options);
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
    { maxSources, tier, admit },
  );
}

/** Adds pasted text; without a title, its first line is the title. */
export async function addTextSource(
  userId: string,
  notebookId: string,
  input: z.input<typeof textInput>,
  options: Limits = {},
): Promise<schema.Source> {
  const { title, text } = textInput.parse(input);
  const { maxSources, tier, admit } = await limits(userId, options);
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
    { maxSources, tier, admit },
  );
  return row!;
}

/** A failed source goes back to the queue; any other state is left as it is. */
export async function retrySource(userId: string, id: string): Promise<schema.Source> {
  const existing = await requireSource(userId, id);
  // Ingesting it again is model calls, as adding it was.
  if (existing.status === "failed") await admitAiRequest(userId, "sources");
  return getDb().transaction(async (tx) => {
    // As everything that settles a source: markFailed then sees the new job, or comes first.
    if (!(await lockNotebook(tx, existing.notebookId, userId))) {
      throw new SourceNotFoundError();
    }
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
    await enqueueIngest(tx, row);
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
    // A note's source (its note goes with it) isn't in the notebook summary.
    if (existing.kind !== "note") await summarizeWhenSettled(tx, existing.notebookId);
    return deleted.fileKey;
  });
  if (fileKey) await removeUnreferencedFiles(storage, [fileKey]);
}

/**
 * Removes the files of deleted sources that no source names any more. A copy of a
 * notebook (src/lib/notebooks/copy.ts) names the same files as the original, so deleting
 * either must leave the files the other still uses. After the commit that deleted the
 * rows, so a rollback never loses a file its row still names; of two deletes of the last
 * two names, the later one sees neither row and removes the file. A file that can't be
 * removed, or a check that fails, is only logged (a file kept is a leak, not a loss).
 */
export async function removeUnreferencedFiles(
  storage: Storage,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 0) return;
  let named: Set<string | null>;
  try {
    const rows = await getDb()
      .select({ key: source.fileKey })
      .from(source)
      .where(inArray(source.fileKey, [...keys]));
    named = new Set(rows.map((row) => row.key));
  } catch (error) {
    console.error("Could not check whether a source's file is still used:", error);
    return;
  }
  for (const key of keys) {
    if (named.has(key)) continue;
    try {
      // oxlint-disable-next-line no-await-in-loop -- one file after another, few at once
      await storage.remove(key);
    } catch (error) {
      console.error("Could not remove a source's file:", error);
    }
  }
}

/**
 * The user's title for a source. A source still being ingested may get its page's title
 * over it when the job finishes (task 1.6's titleFor): the panel offers renaming only once
 * it has settled.
 */
export async function renameSource(
  userId: string,
  id: string,
  title: string,
): Promise<void> {
  const parsed = sourceTitle.parse(title);
  const existing = await requireSource(userId, id);
  await getDb().transaction(async (tx) => {
    await tx.update(source).set({ title: parsed }).where(eq(source.id, existing.id));
    // A note's source: the note's title is the one shown, and the source's follows it.
    if (existing.kind === "note") {
      await tx
        .update(schema.note)
        .set({ title: parsed })
        .where(eq(schema.note.sourceId, existing.id));
    }
  });
}

/** The user's note on a source ("advertorial"); empty removes it. */
export async function setSourceNote(
  userId: string,
  id: string,
  note: string,
): Promise<void> {
  const parsed = sourceNote.parse(note);
  const existing = await requireSource(userId, id);
  await getDb().update(source).set({ note: parsed }).where(eq(source.id, existing.id));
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

/** "Select all" (or none): every source of the notebook; notes keep their own boxes. */
export async function setAllSourcesSelected(
  userId: string,
  notebookId: string,
  selected = true,
): Promise<void> {
  const notebook = await requireNotebook(userId, notebookId);
  await getDb()
    .update(source)
    .set({ selected })
    .where(and(eq(source.notebookId, notebook.id), ne(source.kind, "note")));
}
