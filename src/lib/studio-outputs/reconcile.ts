import "server-only";

import { and, inArray, like, notExists, or, sql } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";
import { payloadField } from "@/lib/jobs/queue";

import { MESSAGES } from "./job";
import { STUDIO_JOB_PREFIX } from "./queries";

// The studio's safety net, as src/lib/ingest/reconcile.ts is ingestion's: an output whose
// job failed without its onFailed (the worker killed in between, a database error there,
// a job type this worker doesn't know) would stay queued or running for ever. The worker
// runs this with the ingestion's sweep (src/worker/index.ts); it fails what no job will
// settle any more.

const { job, studioOutput } = schema;

// A job that ended this recently may still be settling its output (onFailed runs right
// after the failure is recorded): its own message beats the generic one.
export const GRACE_MS = 60_000;

/** Fails the outputs left queued or running without a live job; returns how many. */
export async function reconcileStudioOutputs(
  options: { graceMs?: number } = {},
): Promise<number> {
  const graceSeconds = (options.graceMs ?? GRACE_MS) / 1000;
  const ago = sql`now() - make_interval(secs => ${graceSeconds}::double precision)`;
  const live = getDb()
    .select({ one: sql`1` })
    .from(job)
    .where(
      and(
        like(job.type, `${STUDIO_JOB_PREFIX}%`),
        sql`${payloadField("outputId")} = ${studioOutput.id}::text`,
        or(inArray(job.status, ["queued", "running"]), sql`${job.updatedAt} > ${ago}`),
      ),
    );
  // One statement. Nothing queues a job for an output after the one queued with it (in
  // the same transaction), so none can appear between the check and the change.
  const failed = await getDb()
    .update(studioOutput)
    .set({ status: "failed", progress: null, error: MESSAGES.unexpected })
    .where(and(inArray(studioOutput.status, ["queued", "running"]), notExists(live)))
    .returning({ id: studioOutput.id });
  return failed.length;
}
