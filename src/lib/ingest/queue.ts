import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";

import { schema } from "@/lib/db";
import { enqueue, type Tx } from "@/lib/jobs/queue";

// The ingestion jobs' names and triggers, apart from the jobs themselves: the app enqueues
// them (uploads, the sources panel) without loading extraction, models and pdf.js.

export const INGEST = "ingest";
export const NOTEBOOK_SUMMARY = "notebook-summary";

/** Queues a source's ingestion in the caller's transaction (once while queued). */
export function enqueueIngest(tx: Tx, sourceId: string): Promise<string | null> {
  return enqueue(INGEST, { sourceId }, { tx, dedupeKey: `${INGEST}:${sourceId}` });
}

/**
 * Queues the notebook's summary when none of its sources is queued or processing; call it
 * after a source became ready, failed for good or was removed, in that transaction, with
 * the notebook's row locked (lockNotebook). The lock makes sources that finish at the same
 * time take turns, so the last of them sees the others settled: without it, each could
 * see the other still processing, and no summary would be written. Deduplicated while
 * queued; true when nothing is pending (a job is queued, or already was).
 */
export async function summarizeWhenSettled(tx: Tx, notebookId: string): Promise<boolean> {
  const [pending] = await tx
    .select({ id: schema.source.id })
    .from(schema.source)
    .where(
      and(
        eq(schema.source.notebookId, notebookId),
        inArray(schema.source.status, ["queued", "processing"]),
      ),
    )
    .limit(1);
  if (pending) return false;
  await tx
    .update(schema.notebook)
    // A status for the UI, not a change of the notebook: updatedAt (the home page's
    // order) stays.
    .set({ summaryStatus: "pending", updatedAt: sql`${schema.notebook.updatedAt}` })
    .where(eq(schema.notebook.id, notebookId));
  await enqueue(
    NOTEBOOK_SUMMARY,
    { notebookId },
    { tx, dedupeKey: `${NOTEBOOK_SUMMARY}:${notebookId}` },
  );
  return true;
}
