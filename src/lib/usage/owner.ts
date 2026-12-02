import "server-only";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/lib/db";

// Whose a job is, for its model calls' usage: payloads name a notebook, a source or a
// studio output, never a user (src/lib/db/schema.ts, job), and each of those belongs to a
// notebook. A new job type with one of these fields is covered without a change here.

const ids = z.object({
  notebookId: z.uuid().optional().catch(undefined),
  sourceId: z.uuid().optional().catch(undefined),
  outputId: z.uuid().optional().catch(undefined),
});

/** The owner of the notebook the payload is about; null when it names none or it's gone. */
export async function jobOwner(payload: unknown): Promise<string | null> {
  return (await jobNotebook(payload))?.ownerId ?? null;
}

/** The notebook the payload is about and its owner; null when it names none or it's gone. */
export async function jobNotebook(
  payload: unknown,
): Promise<{ notebookId: string; ownerId: string } | null> {
  const parsed = ids.safeParse(payload);
  if (!parsed.success) return null;
  const { notebookId, sourceId, outputId } = parsed.data;
  const db = getDb();
  const { notebook, source, studioOutput } = schema;
  let id = notebookId;
  if (!id && sourceId) {
    const [row] = await db
      .select({ id: source.notebookId })
      .from(source)
      .where(eq(source.id, sourceId));
    id = row?.id;
  }
  if (!id && outputId) {
    const [row] = await db
      .select({ id: studioOutput.notebookId })
      .from(studioOutput)
      .where(eq(studioOutput.id, outputId));
    id = row?.id;
  }
  if (!id) return null;
  const [row] = await db
    .select({ ownerId: notebook.ownerId })
    .from(notebook)
    .where(eq(notebook.id, id));
  return row ? { notebookId: id, ownerId: row.ownerId } : null;
}
