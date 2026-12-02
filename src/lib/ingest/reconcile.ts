import "server-only";

import { and, eq, inArray, notExists, or, sql } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";
import { payloadField } from "@/lib/jobs/queue";
import { lockNotebook } from "@/lib/notebooks/access";

import { markFailed, MESSAGES } from "./job";
import { INGEST, NOTEBOOK_SUMMARY, summarizeWhenSettled } from "./queue";

// The safety net under the jobs' own bookkeeping. A job that fails for good records that
// first and settles its source afterwards (onFailed), in two steps: a worker killed in
// between, a database error in onFailed, or a job failed by a worker that doesn't know its
// type would leave the source pending for ever, and with it the notebook's summary. The
// worker runs this at startup and every minute (src/worker/index.ts); it finds what no job
// will settle any more and settles it.

const { job, source, notebook } = schema;

// A job that ended this recently may still be settling its source (onFailed runs right
// after the failure is recorded): its own message beats the generic one.
export const GRACE_MS = 60_000;

// A queued or running job of `type` for the row, or one that ended within the grace.
function liveJob(
  type: string,
  key: "sourceId" | "notebookId",
  id: typeof source.id | typeof notebook.id,
) {
  const ago = sql`now() - make_interval(secs => ${GRACE_MS / 1000}::double precision)`;
  return getDb()
    .select({ one: sql`1` })
    .from(job)
    .where(
      and(
        eq(job.type, type),
        sql`${payloadField(key)} = ${id}::text`,
        or(inArray(job.status, ["queued", "running"]), sql`${job.updatedAt} > ${ago}`),
      ),
    );
}

export async function reconcileIngestion(): Promise<{
  sources: number;
  summaries: number;
}> {
  const db = getDb();
  // Sources first: settling them queues their notebooks' summaries.
  const stranded = await db
    .select({ id: source.id })
    .from(source)
    .where(
      and(
        inArray(source.status, ["queued", "processing"]),
        notExists(liveJob(INGEST, "sourceId", source.id)),
      ),
    );
  for (const row of stranded) {
    // markFailed changes only a source still pending and without a live job (a retry's
    // since the query above), under the notebook's lock, and queues the summary.
    // oxlint-disable-next-line no-await-in-loop -- one source after another, rare
    await markFailed(row.id, MESSAGES.unexpected);
  }

  const waiting = await db
    .select({ id: notebook.id })
    .from(notebook)
    .where(
      and(
        eq(notebook.summaryStatus, "pending"),
        notExists(liveJob(NOTEBOOK_SUMMARY, "notebookId", notebook.id)),
      ),
    );
  let summaries = 0;
  for (const row of waiting) {
    // The trigger itself, under the notebook's lock: with sources still pending it waits
    // for them, as it would have. Looked at again under the lock: a run may have settled
    // the summary (or a trigger queued one) since the query above.
    // oxlint-disable-next-line no-await-in-loop -- one notebook after another, rare
    const queued = await db.transaction(async (tx) => {
      if (!(await lockNotebook(tx, row.id))) return false;
      const [current] = await tx
        .select({ status: notebook.summaryStatus })
        .from(notebook)
        .where(eq(notebook.id, row.id));
      if (current?.status !== "pending") return false;
      const [live] = await tx
        .select({ one: sql`1` })
        .from(job)
        .where(
          and(
            eq(job.type, NOTEBOOK_SUMMARY),
            inArray(job.status, ["queued", "running"]),
            eq(payloadField("notebookId"), row.id),
          ),
        )
        .limit(1);
      return !live && (await summarizeWhenSettled(tx, row.id));
    });
    if (queued) summaries++;
  }
  return { sources: stranded.length, summaries };
}
