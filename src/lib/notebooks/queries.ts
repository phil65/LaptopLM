import "server-only";

import { and, count, desc, eq, getTableColumns, isNotNull, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/lib/db";
import { EXAMPLES } from "@/lib/examples/definitions";
import type { Tx } from "@/lib/jobs/queue";
import { removeUnreferencedFiles } from "@/lib/sources/queries";
import * as defaultStorage from "@/lib/storage";
import type { Storage } from "@/lib/storage";
import { LimitError } from "@/lib/usage/errors";
import { quotasFor, userTier, withSignInHint } from "@/lib/usage/limits";

import { EXAMPLE_OWNER_ID, lockNotebook, NotFoundError, parseNotebookId } from "./access";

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

export type NotebookListItem = schema.Notebook & {
  // Sources ready or on their way (queued, processing); failed ones and notes aside, as
  // the sources panel lists them.
  sourceCount: number;
};

// Most recently changed first, like NotebookLM's "Recently opened". One query: the counts
// come from a join grouped by notebook (the primary key, so every notebook column may be
// selected), not from a query per card.
export function listNotebooks(userId: string): Promise<NotebookListItem[]> {
  return listOwnedBy(userId);
}

/**
 * The example notebooks, for everyone's home page: in the definitions' order (the
 * spec's), any others the seed left behind after them.
 */
export async function listExampleNotebooks(): Promise<NotebookListItem[]> {
  const rows = await listOwnedBy(EXAMPLE_OWNER_ID);
  return rows.toSorted((a, b) => order(a.id) - order(b.id));
}

function order(id: string): number {
  const index = EXAMPLES.findIndex((example) => example.id === id);
  return index === -1 ? EXAMPLES.length : index;
}

function listOwnedBy(ownerId: string): Promise<NotebookListItem[]> {
  const { notebook, source } = schema;
  return getDb()
    .select({
      ...getTableColumns(notebook),
      sourceCount: count(source.id),
    })
    .from(notebook)
    .leftJoin(
      source,
      and(
        eq(source.notebookId, notebook.id),
        ne(source.status, "failed"),
        ne(source.kind, "note"),
      ),
    )
    .where(eq(notebook.ownerId, ownerId))
    .groupBy(notebook.id)
    .orderBy(desc(notebook.updatedAt), desc(notebook.createdAt));
}

export type NotebookQuotaOptions = { maxNotebooks?: number };

/**
 * Room for one more notebook of the user's (a new one, or a copy: src/lib/notebooks/
 * copy.ts), else a LimitError. In the transaction that makes it, and held until its end:
 * makes of one user take turns, so two at once can't both pass the count.
 */
export async function checkNotebookQuota(
  tx: Tx,
  userId: string,
  options: NotebookQuotaOptions = {},
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`notebook-cap:${userId}`}, 0))`,
  );
  const tier = await userTier(userId, tx);
  const max = options.maxNotebooks ?? quotasFor(tier).maxNotebooks;
  const [owned] = await tx
    .select({ count: count() })
    .from(schema.notebook)
    .where(eq(schema.notebook.ownerId, userId));
  if ((owned?.count ?? 0) >= max) {
    const noun = max === 1 ? "notebook" : "notebooks";
    throw new LimitError(
      "quota",
      withSignInHint(`You can have at most ${max} ${noun}. Delete one first.`, tier),
    );
  }
}

/**
 * A new notebook, within the user's quota (guests' is lower: src/lib/usage/limits.ts);
 * throws a LimitError over it. `maxNotebooks` overrides the setting (tests).
 */
export async function createNotebook(
  userId: string,
  input: z.input<typeof createInput> = {},
  options: NotebookQuotaOptions = {},
): Promise<schema.Notebook> {
  const values = createInput.parse(input);
  return getDb().transaction(async (tx) => {
    await checkNotebookQuota(tx, userId, options);
    const [row] = await tx
      .insert(schema.notebook)
      .values({ ownerId: userId, ...values })
      .returning();
    return row!;
  });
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

/**
 * Deletes a notebook with everything in it (rows cascade), then its sources' files. The
 * notebook's row is locked first: an upload committing at the same time (it holds the
 * same lock) either commits before, and its file is collected here, or finds the notebook
 * gone and removes its file itself.
 */
export async function deleteNotebook(
  userId: string,
  id: string,
  options: { storage?: Storage } = {},
): Promise<void> {
  const storage = options.storage ?? defaultStorage;
  const notebookId = parseNotebookId(id);
  const fileKeys = await getDb().transaction(async (tx) => {
    if (!(await lockNotebook(tx, notebookId, userId))) throw new NotFoundError();
    const files = await tx
      .select({ fileKey: schema.source.fileKey })
      .from(schema.source)
      .where(
        and(eq(schema.source.notebookId, notebookId), isNotNull(schema.source.fileKey)),
      );
    // Under the notebook's lock, which a studio job finishing takes too: its files are
    // either here or never written (src/lib/studio-outputs/queries.ts, finishOutput).
    const outputs = await tx
      .select({ files: schema.studioOutput.files })
      .from(schema.studioOutput)
      .where(eq(schema.studioOutput.notebookId, notebookId));
    await tx.delete(schema.notebook).where(eq(schema.notebook.id, notebookId));
    return {
      sources: files.map((file) => file.fileKey!),
      outputs: outputs.flatMap((output) => output.files.map((file) => file.key)),
    };
  });
  // Sources' files only where no other notebook's source names them (a copy shares its
  // original's files).
  await removeUnreferencedFiles(storage, fileKeys.sources);
  // After the commit, so a rollback never loses a file its row still names; a file that
  // can't be removed is only logged (the notebook is gone either way). Studio outputs'
  // files are never shared.
  for (const key of fileKeys.outputs) {
    // oxlint-disable-next-line no-await-in-loop -- one file after another, few per notebook
    await storage.remove(key).catch((error: unknown) => {
      console.error("Could not remove a deleted notebook's file:", error);
    });
  }
}
