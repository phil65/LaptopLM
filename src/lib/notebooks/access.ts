import "server-only";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/lib/db";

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

// Every access to a notebook and what's in it starts here (AGENTS.md).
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
