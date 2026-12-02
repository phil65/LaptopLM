"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import { requireUser } from "@/lib/auth/session";
import { NotFoundError } from "@/lib/notebooks/access";
import { copyNotebook } from "@/lib/notebooks/copy";
import { LimitError } from "@/lib/usage/errors";
import {
  createNotebook,
  deleteNotebook,
  notebookEmoji,
  notebookTitle,
  renameNotebook,
  setNotebookEmoji,
} from "@/lib/notebooks/queries";

// Server Actions are public POST endpoints: each one checks the session itself and takes
// its input as unknown. The id is only a string here; the queries turn a malformed or
// foreign one into NotFoundError.

// A missing notebook is a result, not notFound(): from an action that would replace the
// page being shown (home, with one stale card) with the 404.
export type ActionResult = { ok: true } | { ok: false; error: string; notFound?: true };

const NOT_FOUND = "This notebook no longer exists.";

const renameInput = z.object({ id: z.string(), title: notebookTitle });
const emojiInput = z.object({ id: z.string(), emoji: notebookEmoji });
const deleteInput = z.object({ id: z.string() });

// The data isn't cached (no `use cache`), so this is about the client: revalidatePath in
// an action refreshes the page being shown and drops the router's copies of the others,
// so going back home shows the new title.
function refreshNotebook(id: string): void {
  revalidatePath("/");
  revalidatePath(`/notebooks/${id}`);
}

// Runs a change; a missing notebook refreshes home, so a stale card (deleted in another
// tab) disappears. Not the notebook's own path: that page would turn into the 404 under
// the user, who gets a toast and is sent home instead.
async function change(id: string, run: () => Promise<unknown>): Promise<ActionResult> {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
    revalidatePath("/");
    return { ok: false, error: NOT_FOUND, notFound: true };
  }
  // The id went through parseNotebookId in the query: a plain uuid by now.
  refreshNotebook(id);
  return { ok: true };
}

function invalid(error: z.ZodError): ActionResult {
  return { ok: false, error: error.issues[0]?.message ?? "Invalid input" };
}

// Redirects on success; the result type is for callAction(), which turns a failure into
// one.
export async function createNotebookAction(): Promise<ActionResult> {
  const user = await requireUser();
  let notebook;
  try {
    notebook = await createNotebook(user.id);
  } catch (error) {
    // The user's quota: the button shows why.
    if (error instanceof LimitError) return { ok: false, error: error.message };
    throw error;
  }
  revalidatePath("/");
  redirect(`/notebooks/${notebook.id}`);
}

const copyInput = z.object({ id: z.string() });

// "Make a copy" of an example (or of one's own notebook): redirects to the copy.
export async function copyNotebookAction(input: unknown): Promise<ActionResult> {
  const user = await requireUser();
  const parsed = copyInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  let copy;
  try {
    copy = await copyNotebook(user.id, parsed.data.id);
  } catch (error) {
    // The copy counts against the user's notebooks, as a new one does.
    if (error instanceof LimitError) return { ok: false, error: error.message };
    if (!(error instanceof NotFoundError)) throw error;
    revalidatePath("/");
    return { ok: false, error: NOT_FOUND, notFound: true };
  }
  revalidatePath("/");
  redirect(`/notebooks/${copy.id}`);
}

export async function renameNotebookAction(input: unknown): Promise<ActionResult> {
  const user = await requireUser();
  const parsed = renameInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const { id, title } = parsed.data;
  return change(id, () => renameNotebook(user.id, id, title));
}

export async function setNotebookEmojiAction(input: unknown): Promise<ActionResult> {
  const user = await requireUser();
  const parsed = emojiInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const { id, emoji } = parsed.data;
  return change(id, () => setNotebookEmoji(user.id, id, emoji));
}

export async function deleteNotebookAction(input: unknown): Promise<ActionResult> {
  const user = await requireUser();
  const parsed = deleteInput.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const { id } = parsed.data;
  return change(id, () => deleteNotebook(user.id, id));
}
