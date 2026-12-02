import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, eq, sql } from "drizzle-orm";

import { createTestUser } from "./users";

import { getDb, schema } from "@/lib/db";
import { payloadField, type ClaimedJob } from "@/lib/jobs/queue";
import { createNotebook } from "@/lib/notebooks/queries";
import { createStorage } from "@/lib/storage";

// Shared by the studio outputs' tests (src/lib/studio-outputs).

// Storage roots under one temporary folder, which the test file removes after its tests
// (`afterAll(roots.cleanUp)`). Each test gets its own root, so "nothing was left behind"
// is a look at one folder.
export function storageRoots() {
  const base = mkdtempSync(join(tmpdir(), "laptoplm-studio-outputs-test-"));
  return {
    fresh() {
      const root = join(base, crypto.randomUUID());
      return { root, storage: createStorage(root) };
    },
    cleanUp() {
      rmSync(base, { recursive: true, force: true });
    },
  };
}

// Files in a storage root, without the temp files of a write in progress.
export function stored(root: string): string[] {
  try {
    return readdirSync(root).filter((name) => !name.startsWith("."));
  } catch {
    return [];
  }
}

export async function addReadySource(
  notebookId: string,
  values: Partial<typeof schema.source.$inferInsert> = {},
): Promise<schema.Source> {
  const [row] = await getDb()
    .insert(schema.source)
    .values({ notebookId, kind: "text", title: "Ready", status: "ready", ...values })
    .returning();
  return row!;
}

// A user with a notebook that has one ticked ready source.
export async function setup() {
  const user = await createTestUser();
  const notebook = await createNotebook(user.id);
  const source = await addReadySource(notebook.id);
  return { user, notebook, source };
}

export async function outputRow(id: string): Promise<schema.StudioOutput | undefined> {
  const [row] = await getDb()
    .select()
    .from(schema.studioOutput)
    .where(eq(schema.studioOutput.id, id));
  return row;
}

export function jobsOf(outputId: string): Promise<schema.Job[]> {
  return getDb()
    .select()
    .from(schema.job)
    .where(eq(payloadField("outputId"), outputId));
}

// Claims the output's queued job (claim() would take any due job, and other tests' jobs
// share the table).
export async function claimOutputJob(outputId: string): Promise<ClaimedJob> {
  const queued = (await jobsOf(outputId)).find((row) => row.status === "queued");
  if (!queued) throw new Error(`No queued job for output ${outputId}`);
  const [claimed] = await getDb()
    .update(schema.job)
    .set({
      status: "running",
      attempts: sql`${schema.job.attempts} + 1`,
      lockedBy: crypto.randomUUID(),
      lockedUntil: sql`now() + interval '30 seconds'`,
    })
    .where(and(eq(schema.job.id, queued.id), eq(schema.job.status, "queued")))
    .returning();
  return claimed as ClaimedJob;
}
