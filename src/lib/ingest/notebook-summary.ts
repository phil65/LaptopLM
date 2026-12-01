import "server-only";

import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/lib/db";
import { defineJob } from "@/lib/jobs/registry";

import { NOTEBOOK_SUMMARY } from "./queue";

// The notebook summary (the spec's Ingestion section): written from the ready sources'
// summaries once none of the notebook's sources is pending any more (the trigger is
// summarizeWhenSettled in ./queue.ts).

// Task 1.7 writes the summary here. Until then the job only settles the status the
// trigger set: left "pending", the reconciliation sweep (./reconcile.ts) would queue the
// job again every minute.
export const notebookSummaryJob = defineJob({
  type: NOTEBOOK_SUMMARY,
  payload: z.object({ notebookId: z.uuid() }),
  async run({ notebookId }) {
    await getDb()
      .update(schema.notebook)
      .set({ summaryStatus: "none", updatedAt: sql`${schema.notebook.updatedAt}` })
      .where(eq(schema.notebook.id, notebookId));
  },
});
