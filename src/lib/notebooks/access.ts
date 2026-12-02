import "server-only";

import { and, eq, inArray, type SQL } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/lib/db";
import type { Tx } from "@/lib/jobs/queue";

// Missing and someone else's look the same: a guessed ID must not reveal that a notebook
// exists. Pages and actions turn it into notFound().
export class NotFoundError extends Error {
  constructor(message = "Notebook not found") {
    super(message);
    this.name = "NotFoundError";
  }
}

const notebookId = z.uuid();

// Checked before a query: Postgres would answer a malformed uuid with a cast error (a
// 500), not with no rows.
export function parseNotebookId(id: string): string {
  const result = notebookId.safeParse(id);
  if (!result.success) throw new NotFoundError();
  return result.data;
}

// The example notebooks' owner (src/lib/examples): a user row without an account or a
// password, so nobody can sign in as it. Everyone may read its notebooks; only the seed
// script, acting as this user, writes them.
export const EXAMPLE_OWNER_ID = "laptoplm-examples";

// Who may read a notebook: its owner, and everyone an example. Writes never use this:
// they match the owner alone, so every change to an example from anyone else finds no
// notebook (a 404), exactly like another user's.
export function readableBy(userId: string): SQL {
  return inArray(schema.notebook.ownerId, [userId, EXAMPLE_OWNER_ID]);
}

// Every access to a notebook and what's in it starts here (AGENTS.md). For changes: the
// owner's only.
export async function requireNotebook(
  userId: string,
  id: string,
): Promise<schema.Notebook> {
  const [row] = await getDb()
    .select()
    .from(schema.notebook)
    .where(
      and(
        eq(schema.notebook.id, parseNotebookId(id)),
        eq(schema.notebook.ownerId, userId),
      ),
    );
  if (!row) throw new NotFoundError();
  return row;
}

/**
 * For reading only (pages, lists, viewers, files): the user's own notebook or an example.
 * `readOnly` says it's an example the user doesn't own.
 */
export async function requireReadableNotebook(
  userId: string,
  id: string,
): Promise<schema.Notebook & { readOnly: boolean }> {
  const [row] = await getDb()
    .select()
    .from(schema.notebook)
    .where(and(eq(schema.notebook.id, parseNotebookId(id)), readableBy(userId)));
  if (!row) throw new NotFoundError();
  return { ...row, readOnly: row.ownerId !== userId };
}

// Holds the notebook's row for the rest of the transaction: the source limit, deleting the
// notebook, a source finishing (the notebook summary's trigger). Everything that locks
// both takes the notebook first, then its sources (deleting the notebook does the same
// through the cascade), so two of them never wait for each other. False: it's gone (or,
// with an owner, someone else's).
export async function lockNotebook(
  tx: Tx,
  id: string,
  ownerId?: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: schema.notebook.id })
    .from(schema.notebook)
    .where(
      ownerId === undefined
        ? eq(schema.notebook.id, id)
        : and(eq(schema.notebook.id, id), eq(schema.notebook.ownerId, ownerId)),
    )
    .for("update");
  return row !== undefined;
}
