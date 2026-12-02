"use server";

import { z, ZodError } from "zod";

import { requireUser } from "@/lib/auth/session";
import { NotFoundError } from "@/lib/notebooks/access";
import {
  AnswerNotFoundError,
  createNote,
  deleteNote,
  NoteError,
  NoteNotFoundError,
  saveAnswerAsNote,
  updateNote,
} from "@/lib/notes/queries";
import { fieldIssues } from "@/lib/sources/errors";
import { LimitError } from "@/lib/usage/errors";

// The notes' changes, from the sources panel's note editor and the chat's "Save to note"
// (task 3.2). Like the sources actions (./sources.ts): public POST endpoints, each checks
// the session and takes its input as unknown; the queries check the owner. Nothing is
// revalidated: the notes are in the panel's client data (SWR), which the panel refreshes
// after each call and polls while a note is being indexed. Clients call them through
// callAction (src/lib/call-action.ts).

type Fields = { title?: string; markdown?: string };
type Failure = { ok: false; error: string; notFound?: true; fields?: Fields };
export type NoteActionResult = { ok: true } | Failure;
export type NoteCreatedResult = { ok: true; id: string } | Failure;

const NOTEBOOK_GONE = "This notebook no longer exists.";
const INVALID = "Invalid input";

const createInput = z.object({
  notebookId: z.string(),
  title: z.string().optional(),
  markdown: z.string(),
});
const updateInput = z.object({
  id: z.string(),
  title: z.string().optional(),
  markdown: z.string().optional(),
});
const noteRef = z.object({ id: z.string() });
const answerRef = z.object({ notebookId: z.string(), messageId: z.string() });

// A missing note or answer is checked first: their errors are NotFoundErrors too.
function failure(error: unknown): Failure {
  if (error instanceof NoteNotFoundError) {
    return { ok: false, error: "This note no longer exists.", notFound: true };
  }
  if (error instanceof AnswerNotFoundError) {
    return { ok: false, error: "This answer no longer exists.", notFound: true };
  }
  if (error instanceof NotFoundError) {
    return { ok: false, error: NOTEBOOK_GONE, notFound: true };
  }
  if (error instanceof NoteError) return { ok: false, error: error.message };
  // Too many new notes a minute (src/lib/notes/queries.ts).
  if (error instanceof LimitError) return { ok: false, error: error.message };
  if (error instanceof ZodError) {
    const { fields, error: general } = fieldIssues(error, ["title", "markdown"] as const);
    return { ok: false, error: general ?? Object.values(fields)[0] ?? INVALID, fields };
  }
  throw error;
}

export async function createNoteAction(input: unknown): Promise<NoteCreatedResult> {
  const user = await requireUser();
  const parsed = createInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  const { notebookId, title, markdown } = parsed.data;
  try {
    const row = await createNote(user.id, notebookId, { title, markdown });
    return { ok: true, id: row.id };
  } catch (error) {
    return failure(error);
  }
}

export async function updateNoteAction(input: unknown): Promise<NoteActionResult> {
  const user = await requireUser();
  const parsed = updateInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  const { id, title, markdown } = parsed.data;
  try {
    await updateNote(user.id, id, { title, markdown });
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

export async function deleteNoteAction(input: unknown): Promise<NoteActionResult> {
  const user = await requireUser();
  const parsed = noteRef.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  try {
    await deleteNote(user.id, parsed.data.id);
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

export async function saveAnswerAsNoteAction(input: unknown): Promise<NoteCreatedResult> {
  const user = await requireUser();
  const parsed = answerRef.safeParse(input);
  if (!parsed.success) return { ok: false, error: INVALID };
  const { notebookId, messageId } = parsed.data;
  try {
    const row = await saveAnswerAsNote(user.id, notebookId, messageId);
    return { ok: true, id: row.id };
  } catch (error) {
    return failure(error);
  }
}
