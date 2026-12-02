import "server-only";

import { and, eq, inArray, ne, sql } from "drizzle-orm";

import { schema } from "@/lib/db";
import { enqueue, type Tx } from "@/lib/jobs/queue";

// The ingestion jobs' names and triggers, apart from the jobs themselves: the app enqueues
// them (uploads, the sources panel) without loading extraction, models and pdf.js.

export const INGEST = "ingest";
export const NOTEBOOK_SUMMARY = "notebook-summary";

// What ingests in seconds: no docler conversion or image transcription. A URL counts
// (most are pages; one that turns out to be a PDF takes the quick lane for its
// conversion, src/lib/jobs/queue.ts).
const QUICK_KINDS: ReadonlySet<schema.Source["kind"]> = new Set(["text", "url", "note"]);

/** Whether a source of this kind ingests in seconds (the queue's quick jobs). */
export function quickIngest(kind: schema.Source["kind"]): boolean {
  return QUICK_KINDS.has(kind);
}

/**
 * Queues a source's ingestion in the caller's transaction (once while queued). `runAfter`
 * delays it: saves of a note within the delay share the one queued job. `kind` says
 * whether it's a quick job.
 */
export function enqueueIngest(
  tx: Tx,
  source: { id: string; kind: schema.Source["kind"] },
  options: { runAfter?: Date } = {},
): Promise<string | null> {
  return enqueue(
    INGEST,
    { sourceId: source.id },
    {
      tx,
      dedupeKey: `${INGEST}:${source.id}`,
      runAfter: options.runAfter,
      quick: quickIngest(source.kind),
    },
  );
}

/**
 * The sources the notebook summary is made from, and waits for: all but notes (the user's
 * own writing, or answers and reports made from the sources). A note's edits re-index it
 * often; they mustn't hold back or regenerate the summary.
 */
export function summarizedSource() {
  return ne(schema.source.kind, "note");
}

/**
 * Queues the notebook's summary when none of its (summarized) sources is queued or processing; call it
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
        summarizedSource(),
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
    // One model call on the sources' summaries.
    { tx, dedupeKey: `${NOTEBOOK_SUMMARY}:${notebookId}`, quick: true },
  );
  return true;
}
