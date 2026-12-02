import "server-only";

import { and, asc, count, desc, eq, getTableColumns, lt, sql } from "drizzle-orm";
import { z } from "zod";

import { withoutCitationMarkers } from "@/lib/chat/messages";
import { getDb, schema } from "@/lib/db";
import { sanitizeMarkdown } from "@/lib/ingest/extract/markdown";
import { enqueueIngest } from "@/lib/ingest/queue";
import type { Tx } from "@/lib/jobs/queue";
import {
  lockNotebook,
  NotFoundError,
  readableBy,
  requireNotebook,
  requireReadableNotebook,
} from "@/lib/notebooks/access";
import { displayTitle, firstLineTitle } from "@/lib/sources/queries";
import { MESSAGES } from "@/lib/usage/errors";
import { answerTitle } from "./title";
import { quotasFor, takeQuota, takeRate, userTier } from "@/lib/usage/limits";

// Notes (the spec's Data model): written by the user, saved from a chat answer, or written
// by the studio. Each ready note has a `source` row of kind note holding the indexed copy
// of its text, so a ticked note is searched like any source; every save that changes the
// text queues that source's ingestion again. The ingest job treats notes cheaply (no
// extraction, no summary: src/lib/ingest/job.ts).
//
// Limits: notes don't count toward MAX_SOURCES_PER_NOTEBOOK (NotebookLM keeps them apart
// too, with a few hundred per notebook); a notebook holds at most MAX_NOTES_PER_NOTEBOOK
// of them, checked under the notebook's lock like the source limit.

const { note, source, chatMessage, notebook } = schema;

export const MAX_NOTES_PER_NOTEBOOK = 100;
// About 40 pages: a long report fits, a book doesn't (that's a source to upload).
export const MAX_NOTE_LENGTH = 100_000;
const MAX_TITLE = 200;
// A studio note streaming for longer than this was left by a process that died (a report
// streams for at most two minutes, src/lib/studio/reports.ts): it no longer blocks the next
// one, and is failed when that one starts.
export const STUDIO_NOTE_STALE_MS = 3 * 60_000;
// A save queues the note's indexing this much later: saves within it (an editor saving as
// the user types) share the one queued job, deduplicated by its key.
export const REINDEX_DELAY_MS = 3000;

export class NoteNotFoundError extends NotFoundError {
  constructor() {
    super("Note not found");
    this.name = "NoteNotFoundError";
  }
}

// The chat answer to save: missing, not an answer, or in another (or someone else's)
// notebook.
export class AnswerNotFoundError extends NotFoundError {
  constructor() {
    super("Answer not found");
    this.name = "AnswerNotFoundError";
  }
}

// A refusal the UI shows as it is.
export class NoteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoteError";
  }
}

// One studio note streams at a time per notebook: a second report while one is written
// would double the model calls for what the user usually started twice by accident.
export class StudioBusyError extends NoteError {
  constructor() {
    super("A report is already being written in this notebook.");
    this.name = "StudioBusyError";
  }
}

export class NoteLimitError extends NoteError {
  constructor(maxNotes: number) {
    super(`A notebook can have at most ${maxNotes} notes.`);
    this.name = "NoteLimitError";
  }
}

const noteId = z.uuid();

// A title on one line, as a source's (src/lib/sources/queries.ts).
const lineTitle = z
  .string()
  .regex(/^\P{Cc}*$/u, "The title can't contain control characters")
  .transform(displayTitle);
const tooLong = `The title can have at most ${MAX_TITLE} characters`;
const noteTitle = lineTitle.pipe(
  z.string().min(1, "The title can't be empty").max(MAX_TITLE, tooLong),
);
// Empty: the note's first line is its title.
const optionalTitle = lineTitle.pipe(z.string().max(MAX_TITLE, tooLong)).optional();

// The user's own text: stored as it is, but without NUL, which Postgres refuses in text.
const noteText = z
  .string()
  .max(MAX_NOTE_LENGTH, `A note can have at most ${MAX_NOTE_LENGTH} characters`)
  .transform((text) => text.replaceAll("\0", ""));

const createInput = z.object({ title: optionalTitle, markdown: noteText });
const updateInput = z
  .object({ title: noteTitle.optional(), markdown: noteText.optional() })
  .refine((input) => input.title !== undefined || input.markdown !== undefined, {
    message: "Nothing to change",
  });
const studioInput = z.object({
  studioType: z.string().regex(/^[a-z][a-z_]{0,39}$/, "Invalid studio type"),
  title: noteTitle,
});

export type NoteLimits = {
  maxNotes?: number;
  // The per-minute rate of new notes (each is an indexing job); the settings otherwise.
  requestsPerMinute?: number;
};
export type StudioNoteOptions = NoteLimits & { staleAfterMs?: number };

// Text from a model (a chat answer, a studio report) is untrusted: only http(s) and
// mailto links, images as their alt text. NUL out, as from the user's.
function untrustedText(markdown: string): string {
  return sanitizeMarkdown(markdown.replaceAll("\0", ""));
}

// What the note's source indexes: a saved answer's or a report's [n] markers point into
// its own citations; in a search result they would look like the passages' numbers.
function indexedText(kind: schema.Note["kind"], markdown: string): string {
  return kind === "manual" ? markdown : withoutCitationMarkers(markdown);
}

function titleFromText(markdown: string): string {
  return markdown.trim() === "" ? "New note" : firstLineTitle(markdown);
}

// The note, if it is in one of the user's notebooks (or, `readable`, in an example):
// missing, malformed and someone else's look the same.
async function requireNote(
  userId: string,
  id: string,
  db: Pick<Tx, "select"> = getDb(),
  readable = false,
): Promise<schema.Note> {
  const parsed = noteId.safeParse(id);
  if (!parsed.success) throw new NoteNotFoundError();
  const [row] = await db
    .select({ note })
    .from(note)
    .innerJoin(notebook, eq(notebook.id, note.notebookId))
    .where(
      and(
        eq(note.id, parsed.data),
        readable ? readableBy(userId) : eq(notebook.ownerId, userId),
      ),
    );
  if (!row) throw new NoteNotFoundError();
  return row.note;
}

async function noteCount(tx: Tx, notebookId: string): Promise<number> {
  const [row] = await tx
    .select({ count: count() })
    .from(note)
    .where(eq(note.notebookId, notebookId));
  return row?.count ?? 0;
}

function queueIndexing(tx: Tx, sourceId: string): Promise<string | null> {
  return enqueueIngest(
    tx,
    { id: sourceId, kind: "note" },
    {
      runAfter: new Date(Date.now() + REINDEX_DELAY_MS),
    },
  );
}

// A new source for a ready note, queued for indexing. Not selected: as in NotebookLM,
// notes stay apart from the sources, so answers and studio outputs don't cite the
// model's own briefing doc back (exploration F2); the user can tick one on purpose.
async function addNoteSource(
  tx: Tx,
  row: Pick<schema.Note, "notebookId" | "kind" | "title" | "markdown">,
): Promise<string> {
  const [created] = await tx
    .insert(source)
    .values({
      notebookId: row.notebookId,
      kind: "note",
      status: "queued",
      selected: false,
      title: row.title,
      markdown: indexedText(row.kind, row.markdown),
      contentType: "text/markdown",
    })
    .returning({ id: source.id });
  await queueIndexing(tx, created!.id);
  return created!.id;
}

// Inserts a note (and, unless it is still streaming, its source) under the notebook's
// lock, within the note limit.
async function insertNote(
  userId: string,
  notebookId: string,
  values: Omit<typeof note.$inferInsert, "notebookId" | "sourceId">,
  options: NoteLimits,
  // Runs under the notebook's lock, before the limit check.
  check?: (tx: Tx, notebookId: string) => Promise<void>,
): Promise<schema.Note> {
  const maxNotes = options.maxNotes ?? MAX_NOTES_PER_NOTEBOOK;
  const owned = await requireNotebook(userId, notebookId);
  // A note with text is indexed (a job, embeddings): new ones count against the user's
  // per-minute rate, as new sources do (security review, Gemini limits #5). A streaming
  // studio note was admitted by its report's route.
  if (values.status !== "streaming") {
    await takeRate(userId, "notes", { requestsPerMinute: options.requestsPerMinute });
  }
  return getDb().transaction(async (tx) => {
    // Deleted since the check above.
    if (!(await lockNotebook(tx, owned.id, userId))) throw new NotFoundError();
    await check?.(tx, owned.id);
    if ((await noteCount(tx, owned.id)) >= maxNotes) throw new NoteLimitError(maxNotes);
    const row = { ...values, notebookId: owned.id };
    const sourceId =
      row.status === "streaming"
        ? null
        : await addNoteSource(tx, { ...row, markdown: row.markdown ?? "" });
    const [created] = await tx
      .insert(note)
      .values({ ...row, sourceId })
      .returning();
    return created!;
  });
}

export type NoteListEntry = Omit<schema.Note, "markdown" | "citations">;

/** The notebook's notes, oldest first, without their text. */
export async function listNotes(
  userId: string,
  notebookId: string,
): Promise<NoteListEntry[]> {
  const owned = await requireNotebook(userId, notebookId);
  const {
    markdown: _markdown,
    citations: _citations,
    ...columns
  } = getTableColumns(note);
  return getDb()
    .select(columns)
    .from(note)
    .where(eq(note.notebookId, owned.id))
    .orderBy(asc(note.createdAt), asc(note.id));
}

/**
 * The notebook's written notes with their text, oldest first, for "Export all notes": the
 * user's notebook or an example (NotFoundError otherwise). A studio note still being
 * written, or one that failed, isn't one yet.
 */
export async function notesForExport(
  userId: string,
  notebookId: string,
): Promise<{
  title: string;
  notes: Pick<schema.Note, "title" | "markdown" | "citations">[];
}> {
  const readable = await requireReadableNotebook(userId, notebookId);
  const notes = await getDb()
    .select({ title: note.title, markdown: note.markdown, citations: note.citations })
    .from(note)
    .where(and(eq(note.notebookId, readable.id), eq(note.status, "ready")))
    .orderBy(asc(note.createdAt), asc(note.id));
  return { title: readable.title, notes };
}

export type NoteView = schema.Note & {
  // Its source's state: whether it's indexed, and the checkbox (null without a source).
  indexStatus: schema.Source["status"] | null;
  error: string | null;
  selected: boolean | null;
};

/** One note for the editor (or an example's for reading), with its text and citations. */
export async function getNote(userId: string, id: string): Promise<NoteView> {
  const row = await requireNote(userId, id, getDb(), true);
  const [indexed] = row.sourceId
    ? await getDb()
        .select({ status: source.status, error: source.error, selected: source.selected })
        .from(source)
        .where(eq(source.id, row.sourceId))
    : [];
  return {
    ...row,
    indexStatus: indexed?.status ?? null,
    error: indexed?.error ?? null,
    selected: indexed?.selected ?? null,
  };
}

/**
 * A note the user writes; without a title, its first line is the title. Throws a ZodError
 * for invalid input, NoteLimitError when the notebook is full.
 */
export async function createNote(
  userId: string,
  notebookId: string,
  input: z.input<typeof createInput>,
  options: NoteLimits = {},
): Promise<schema.Note> {
  const { title, markdown } = createInput.parse(input);
  return insertNote(
    userId,
    notebookId,
    { kind: "manual", title: title || titleFromText(markdown), markdown },
    options,
  );
}

/**
 * Saves one of the notebook's stored answers as a note: its text (sanitized: a model wrote
 * it) with its [n] markers, and its citations, which keep their passages. `messageId`:
 * the answer's ID in the chat (useChat's, `client_id`), which is all the browser knows.
 */
export async function saveAnswerAsNote(
  userId: string,
  notebookId: string,
  messageId: string,
  options: NoteLimits = {},
): Promise<schema.Note> {
  const owned = await requireNotebook(userId, notebookId);
  const parsed = z.string().min(1).max(64).safeParse(messageId);
  if (!parsed.success) throw new AnswerNotFoundError();
  const [message] = await getDb()
    .select({
      text: chatMessage.text,
      citations: chatMessage.citations,
      seq: chatMessage.seq,
    })
    .from(chatMessage)
    .where(
      and(
        eq(chatMessage.clientId, parsed.data),
        eq(chatMessage.notebookId, owned.id),
        eq(chatMessage.role, "assistant"),
      ),
    );
  if (!message) throw new AnswerNotFoundError();
  const markdown = untrustedText(message.text);
  if (markdown.trim() === "") throw new NoteError("This answer has no text to save.");
  // The question it answers: the user's message right before it.
  const [question] = await getDb()
    .select({ text: chatMessage.text })
    .from(chatMessage)
    .where(
      and(
        eq(chatMessage.notebookId, owned.id),
        eq(chatMessage.role, "user"),
        lt(chatMessage.seq, message.seq),
      ),
    )
    .orderBy(desc(chatMessage.seq))
    .limit(1);
  return insertNote(
    userId,
    owned.id,
    {
      kind: "saved_answer",
      title: answerTitle(question?.text ?? null, withoutCitationMarkers(markdown)),
      markdown,
      citations: message.citations,
    },
    options,
  );
}

// Under the notebook's lock, so two reports started at once can't both pass: stale
// streaming notes fail, a live one refuses the new one.
async function noOtherStreaming(
  tx: Tx,
  notebookId: string,
  staleAfterMs: number,
): Promise<void> {
  const streaming = and(eq(note.notebookId, notebookId), eq(note.status, "streaming"));
  const staleAfter = `${staleAfterMs} milliseconds`;
  await tx
    .update(note)
    .set({ status: "failed" })
    .where(and(streaming, lt(note.createdAt, sql`now() - ${staleAfter}::interval`)));
  const [live] = await tx.select({ id: note.id }).from(note).where(streaming).limit(1);
  if (live) throw new StudioBusyError();
}

/**
 * A studio note, empty and streaming: it has no source (and isn't searched) until
 * finishStudioNote. For the studio (task 3.4), which owner-checks here and then writes.
 * Throws StudioBusyError while another studio note of the notebook is streaming.
 */
export async function createStudioNote(
  userId: string,
  notebookId: string,
  input: z.input<typeof studioInput>,
  options: StudioNoteOptions = {},
): Promise<schema.Note> {
  const { studioType, title } = studioInput.parse(input);
  const staleAfterMs = options.staleAfterMs ?? STUDIO_NOTE_STALE_MS;
  return insertNote(
    userId,
    notebookId,
    { kind: "studio", studioType, title, markdown: "", status: "streaming" },
    options,
    (tx, id) => noOtherStreaming(tx, id, staleAfterMs),
  );
}

/**
 * A studio note's finished text: the note becomes ready and gets its source, queued for
 * indexing. False when the note is gone or no longer streaming (deleted, or failed).
 */
export async function finishStudioNote(
  id: string,
  markdown: string,
  citations: schema.ChatCitation[] = [],
): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const [current] = await tx
      .select({ notebookId: note.notebookId })
      .from(note)
      .where(eq(note.id, id));
    if (!current || !(await lockNotebook(tx, current.notebookId))) return false;
    const [finished] = await tx
      .update(note)
      .set({
        status: "ready",
        // Cut (a report is far shorter), then made well-formed: a cut can split a pair.
        markdown: untrustedText(markdown.slice(0, MAX_NOTE_LENGTH).toWellFormed()),
        citations,
      })
      .where(and(eq(note.id, id), eq(note.status, "streaming")))
      .returning();
    if (!finished) return false;
    const sourceId = await addNoteSource(tx, finished);
    await tx.update(note).set({ sourceId }).where(eq(note.id, id));
    return true;
  });
}

/** A studio note whose writing failed; false when it isn't streaming (any more). */
export async function failStudioNote(id: string): Promise<boolean> {
  const rows = await getDb()
    .update(note)
    .set({ status: "failed" })
    .where(and(eq(note.id, id), eq(note.status, "streaming")))
    .returning({ id: note.id });
  return rows.length > 0;
}

/**
 * A new title or text. A changed text queues the note's indexing again (saves in quick
 * succession share one job); until it's done, the note isn't searched. Throws NoteError
 * for a new text of a note that isn't hand-written, and for a studio note that isn't
 * ready.
 */
// Edits that index a note again, a minute, per request the routes allow: the editor saves
// after each pause in typing, so well above what a person types, and far below the
// thousands a script could make across a notebook's notes (security review, Gemini #4).
const EDITS_PER_REQUEST = 6;

export async function updateNote(
  userId: string,
  id: string,
  input: z.input<typeof updateInput>,
  options: { editsPerMinute?: number } = {},
): Promise<schema.Note> {
  const { title, markdown } = updateInput.parse(input);
  const existing = await requireNote(userId, id);
  // Only a hand-written note's text is the user's to change (the UI offers no more). A
  // saved answer's or a report's text was sanitized once, at its model's length; text sent
  // for one would be sanitized here, in the app's process, at 100,000 characters, which
  // can take minutes for everyone (security review INPUT-1).
  if (markdown !== undefined && existing.kind !== "manual") {
    throw new NoteError("Only your own notes can be edited. Rename this one instead.");
  }
  return getDb().transaction(async (tx) => {
    if (!(await lockNotebook(tx, existing.notebookId, userId))) {
      throw new NoteNotFoundError();
    }
    const [current] = await tx.select().from(note).where(eq(note.id, existing.id));
    if (!current) throw new NoteNotFoundError();
    if (current.status === "streaming")
      throw new NoteError("This note is still being written.");
    if (current.status === "failed") {
      throw new NoteError("This note couldn't be written. Delete it and try again.");
    }
    const text = markdown ?? current.markdown;
    const [updated] = await tx
      .update(note)
      .set({ title: title ?? current.title, markdown: text })
      .where(eq(note.id, current.id))
      .returning();
    if (!updated) throw new NoteNotFoundError();
    if (!updated.sourceId) {
      // A ready note always has one; made here should it ever be missing.
      const sourceId = await addNoteSource(tx, updated);
      const [linked] = await tx
        .update(note)
        .set({ sourceId })
        .where(eq(note.id, updated.id))
        .returning();
      return linked!;
    }
    const reindex = text !== current.markdown;
    if (reindex) {
      // In the transaction: an edit refused here isn't saved (the editor keeps it
      // unsaved and sends it with the next save).
      const max =
        options.editsPerMinute ??
        quotasFor(await userTier(userId, tx)).requestsPerMinute * EDITS_PER_REQUEST;
      await takeQuota(
        userId,
        "rate:note-edits",
        { max, windowMs: 60_000, message: MESSAGES.rate, kind: "rate" },
        tx,
      );
    }
    await tx
      .update(source)
      .set({
        title: updated.title,
        ...(reindex && {
          markdown: indexedText(updated.kind, text),
          status: "queued" as const,
          error: null,
        }),
      })
      .where(eq(source.id, updated.sourceId));
    if (reindex) await queueIndexing(tx, updated.sourceId);
    return updated;
  });
}

/** Deletes a note, its source and its chunks (a job indexing it finds it gone). */
export async function deleteNote(userId: string, id: string): Promise<void> {
  const existing = await requireNote(userId, id);
  await getDb().transaction(async (tx) => {
    if (!(await lockNotebook(tx, existing.notebookId, userId))) {
      throw new NoteNotFoundError();
    }
    const [deleted] = await tx
      .delete(note)
      .where(eq(note.id, existing.id))
      .returning({ sourceId: note.sourceId });
    if (!deleted) throw new NoteNotFoundError();
    // Its chunks go with it (cascade).
    if (deleted.sourceId) await tx.delete(source).where(eq(source.id, deleted.sourceId));
  });
}
