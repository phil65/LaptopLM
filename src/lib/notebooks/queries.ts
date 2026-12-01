import "server-only";

import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/lib/db";

import { NotFoundError, parseNotebookId } from "./access";

// One line of text: no control characters (NUL, line breaks, tabs, C1 codes), which
// Postgres rejects (NUL) or the UI can't show on one line.
export const notebookTitle = z
  .string()
  .trim()
  .min(1, "The title can't be empty")
  .max(200, "The title can have at most 200 characters")
  .regex(/^\P{Cc}*$/u, "The title can't contain control characters");

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
// A pictograph (🧪, ❤️, 👩🏽‍🔬) or a flag (two regional indicators, which aren't pictographs).
const EMOJI = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2})/u;

// One emoji as the notebook's icon. The length cap stops one "grapheme" carrying hundreds
// of combining marks; the longest real emoji (ZWJ sequences with skin tones, subdivision
// flags) have about 15 UTF-16 code units.
export const notebookEmoji = z
  .string()
  .max(32)
  .refine((value) => [...graphemes.segment(value)].length === 1 && EMOJI.test(value), {
    message: "Must be a single emoji",
  });

const createInput = z.object({
  title: notebookTitle.optional(),
  emoji: notebookEmoji.optional(),
});

// Most recently changed first, like NotebookLM's "Recently opened".
export function listNotebooks(userId: string): Promise<schema.Notebook[]> {
  return getDb()
    .select()
    .from(schema.notebook)
    .where(eq(schema.notebook.ownerId, userId))
    .orderBy(desc(schema.notebook.updatedAt), desc(schema.notebook.createdAt));
}

export async function createNotebook(
  userId: string,
  input: z.input<typeof createInput> = {},
): Promise<schema.Notebook> {
  const values = createInput.parse(input);
  const [row] = await getDb()
    .insert(schema.notebook)
    .values({ ownerId: userId, ...values })
    .returning();
  return row!;
}

// Owner-scoped writes: the WHERE carries the owner, so another user's notebook matches no
// row, exactly like a missing one, and no read-then-write race is possible.
async function updateOwned(
  userId: string,
  id: string,
  values: Partial<Pick<schema.Notebook, "title" | "emoji">>,
): Promise<schema.Notebook> {
  const [row] = await getDb()
    .update(schema.notebook)
    .set(values)
    .where(
      and(
        eq(schema.notebook.id, parseNotebookId(id)),
        eq(schema.notebook.ownerId, userId),
      ),
    )
    .returning();
  if (!row) throw new NotFoundError();
  return row;
}

export async function renameNotebook(
  userId: string,
  id: string,
  title: string,
): Promise<schema.Notebook> {
  return updateOwned(userId, id, { title: notebookTitle.parse(title) });
}

export async function setNotebookEmoji(
  userId: string,
  id: string,
  emoji: string,
): Promise<schema.Notebook> {
  return updateOwned(userId, id, { emoji: notebookEmoji.parse(emoji) });
}

export async function deleteNotebook(userId: string, id: string): Promise<void> {
  const deleted = await getDb()
    .delete(schema.notebook)
    .where(
      and(
        eq(schema.notebook.id, parseNotebookId(id)),
        eq(schema.notebook.ownerId, userId),
      ),
    )
    .returning({ id: schema.notebook.id });
  if (deleted.length === 0) throw new NotFoundError();
}
