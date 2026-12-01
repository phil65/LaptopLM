import "server-only";

import { z } from "zod";

import { defineJob } from "@/lib/jobs/registry";

import { NOTEBOOK_SUMMARY } from "./queue";

// The notebook summary (the spec's Ingestion section): written from the ready sources'
// summaries once none of the notebook's sources is pending any more (the trigger is
// summarizeWhenSettled in ./queue.ts).

// Task 1.7 writes the summary here; until then the job only exists, so that the queued
// jobs don't fail as an unknown type.
export const notebookSummaryJob = defineJob({
  type: NOTEBOOK_SUMMARY,
  payload: z.object({ notebookId: z.uuid() }),
  async run() {},
});
