import "server-only";

import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  inArray,
  ne,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/lib/db";
import { cleanText } from "@/lib/ingest/extract/meta";
import { enqueue, type Tx } from "@/lib/jobs/queue";
import {
  lockNotebook,
  NotFoundError,
  requireNotebook,
  requireReadableNotebook,
} from "@/lib/notebooks/access";
import * as defaultStorage from "@/lib/storage";
import type { Storage } from "@/lib/storage";
import {
  admitAiRequest,
  type AdmitOptions,
  DAILY_OUTPUTS,
  DAY_MS,
  type DailyOutput,
  quotasFor,
  takeQuota,
  userTier,
  withSignInHint,
} from "@/lib/usage/limits";

import {
  createStudioOutputInput,
  DEFAULT_TITLES,
  type CreateStudioOutputInput,
  type StudioOutputType,
} from "./options";

// Studio outputs other than reports (the spec's Studio section): the audio overview, mind
// maps, quizzes, flashcards, presentations, videos, infographics, data tables. Each is a
// row made here with its job in one transaction; the job (./job.ts, defineStudioJob)
// marks it running, reports progress and finishes or fails it. Every change a job makes
// is guarded by the status: only a queued or running output changes, so an output that
// was deleted or already settled stays as it is, and the job learns so from `false`.

const { studioOutput, source, notebook } = schema;

// Queued or running at once, across all of a user's notebooks: each one is model calls
// (and TTS, Chromium, ffmpeg) for the worker. The settings by tier (quotasFor: guests 3,
// signed-in users 20) unless a caller passes its own.
// One retry for a transient failure: an attempt starts over, and each costs model calls.
export const STUDIO_MAX_ATTEMPTS = 2;
const ACTIVE: schema.StudioOutput["status"][] = ["queued", "running"];
const SETTLED: schema.StudioOutput["status"][] = ["ready", "failed"];
const MAX_TITLE = 200;
const MAX_STEP = 100;

// Every studio job's type starts with it: the reconciliation sweep finds them by it.
export const STUDIO_JOB_PREFIX = "studio-";

/** The job type of an output type: `studio-mind-map`, `studio-audio`, … */
export function studioJobType(type: StudioOutputType): string {
  return `${STUDIO_JOB_PREFIX}${type.replaceAll("_", "-")}`;
}

export class StudioOutputNotFoundError extends NotFoundError {
  constructor() {
    super("Studio output not found");
    this.name = "StudioOutputNotFoundError";
  }
}

// A refusal the UI shows as it is.
export class StudioOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioOutputError";
  }
}

export class StudioOutputLimitError extends StudioOutputError {
  constructor(max: number) {
    super(
      `At most ${max} studio outputs can be in progress at once. Wait for some to finish.`,
    );
    this.name = "StudioOutputLimitError";
  }
}

// A file as the client sees it: the storage key stays on the server, the URL is the
// owner-checked route's.
export type StudioOutputFileView = Omit<schema.StudioOutputFile, "key"> & { url: string };
export type StudioOutputView = Omit<schema.StudioOutput, "files"> & {
  files: StudioOutputFileView[];
};
// The studio's list: everything but the content, which can be large (a script, slides).
export type StudioOutputListEntry = Omit<StudioOutputView, "content">;

export function fileUrl(outputId: string, position: number): string {
  return `/api/studio-outputs/${outputId}/files/${position}`;
}

function filesView(id: string, files: schema.StudioOutputFile[]): StudioOutputFileView[] {
  return files.map((file, position) => {
    const { key: _, ...view } = file;
    return Object.assign(view, { url: fileUrl(id, position) });
  });
}

function toView(row: schema.StudioOutput): StudioOutputView {
  return { ...row, files: filesView(row.id, row.files) };
}

const outputId = z.uuid();

// The output, if it is in one of the user's notebooks (or, `readable`, in an example);
// missing and someone else's look the same.
async function requireOutput(
  userId: string,
  id: string,
  readable = false,
): Promise<schema.StudioOutput> {
  const parsed = outputId.safeParse(id);
  if (!parsed.success) throw new StudioOutputNotFoundError();
  const [row] = await getDb()
    .select()
    .from(studioOutput)
    .where(eq(studioOutput.id, parsed.data));
  if (!row) throw new StudioOutputNotFoundError();
  try {
    await (readable ? requireReadableNotebook : requireNotebook)(userId, row.notebookId);
  } catch (error) {
    if (error instanceof NotFoundError) throw new StudioOutputNotFoundError();
    throw error;
  }
  return row;
}

// What a daily quota's message calls them.
const DAILY_NOUNS: Record<DailyOutput, [string, string]> = {
  audio: ["audio overview", "audio overviews"],
  video: ["video overview", "video overviews"],
  infographic: ["infographic", "infographics"],
  presentation: ["presentation", "presentations"],
};

function isDailyOutput(type: StudioOutputType): type is DailyOutput {
  return (DAILY_OUTPUTS as readonly string[]).includes(type);
}

export type StudioOutputLimits = {
  // The user's quota (src/lib/usage/limits.ts) by default.
  maxActive?: number;
  // Outputs a day by type (audio, video, infographic); the user's quotas
  // (src/lib/usage/limits.ts) by default.
  perDay?: Partial<Record<DailyOutput, number>>;
  // The rate limit's and the budget's values; the settings otherwise.
  admit?: AdmitOptions;
};

// The cap is per user, over all their notebooks: creates (and retries) in two notebooks
// at once take turns here (after the notebook's lock, which nothing takes after this one).
async function checkCap(tx: Tx, userId: string, maxActive: number): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`studio-output-cap:${userId}`}, 0))`,
  );
  const [active] = await tx
    .select({ count: count() })
    .from(studioOutput)
    .innerJoin(notebook, eq(notebook.id, studioOutput.notebookId))
    .where(and(eq(notebook.ownerId, userId), inArray(studioOutput.status, ACTIVE)));
  if ((active?.count ?? 0) >= maxActive) throw new StudioOutputLimitError(maxActive);
}

/**
 * A new output of the notebook, queued with its job (`studio-<type>`, payload
 * `{ outputId }`). Throws ZodError for invalid options, NotFoundError for a notebook that
 * isn't the user's, StudioOutputError without a ticked ready source or over the cap,
 * LimitError over the user's rate or daily quota (audio, video, infographic) or past
 * the daily budget.
 */
export async function createStudioOutput(
  userId: string,
  notebookId: string,
  input: CreateStudioOutputInput,
  limits: StudioOutputLimits = {},
): Promise<StudioOutputView> {
  const choice = createStudioOutputInput.parse(input);
  const owned = await requireNotebook(userId, notebookId);
  // Making it is model calls: the user's rate and today's budget first (a LimitError).
  const tier = await userTier(userId);
  const maxActive = limits.maxActive ?? quotasFor(tier).maxActiveOutputs;
  await admitAiRequest(userId, "studio", { tier, ...limits.admit });
  return getDb().transaction(async (tx) => {
    if (!(await lockNotebook(tx, owned.id, userId))) throw new NotFoundError();
    await checkCap(tx, userId, maxActive);
    // What the studio context (src/lib/studio/context.ts) reads: the ticked ready sources.
    const sources = await tx
      .select({ id: source.id })
      .from(source)
      .where(
        and(
          eq(source.notebookId, owned.id),
          eq(source.status, "ready"),
          eq(source.selected, true),
        ),
      )
      .orderBy(asc(source.createdAt), asc(source.id));
    if (sources.length === 0) {
      throw new StudioOutputError("Tick at least one ready source first.");
    }
    // Counted with the output, in its transaction: one refused for another reason isn't
    // counted, and one deleted later stays counted (it was made).
    if (isDailyOutput(choice.type)) {
      const type = choice.type;
      const max = limits.perDay?.[type] ?? quotasFor(tier).perDay[type];
      const [one, many] = DAILY_NOUNS[type];
      await takeQuota(
        userId,
        type,
        {
          max,
          windowMs: DAY_MS,
          message: withSignInHint(
            `You can make ${max} ${max === 1 ? one : many} a day.`,
            tier,
          ),
        },
        tx,
      );
    }
    const [row] = await tx
      .insert(studioOutput)
      .values({
        notebookId: owned.id,
        type: choice.type,
        options: choice.options,
        title: DEFAULT_TITLES[choice.type],
        sourceIds: sources.map((found) => found.id),
      })
      .returning();
    await enqueue(
      studioJobType(choice.type),
      { outputId: row!.id },
      { tx, dedupeKey: `studio-output:${row!.id}`, maxAttempts: STUDIO_MAX_ATTEMPTS },
    );
    return toView(row!);
  });
}

/** The notebook's outputs (an example's too), newest first, without their content. */
export async function listStudioOutputs(
  userId: string,
  notebookId: string,
): Promise<StudioOutputListEntry[]> {
  const owned = await requireReadableNotebook(userId, notebookId);
  const { content: _, ...columns } = getTableColumns(studioOutput);
  const rows = await getDb()
    .select(columns)
    .from(studioOutput)
    .where(
      and(
        eq(studioOutput.notebookId, owned.id),
        // An example's failed outputs are the seed's business (it makes them again), not
        // its visitors', who can't retry or delete them.
        owned.readOnly ? ne(studioOutput.status, "failed") : undefined,
      ),
    )
    .orderBy(desc(studioOutput.createdAt), desc(studioOutput.id));
  return rows.map((row) => {
    const { files, ...rest } = row;
    return Object.assign(rest, { files: filesView(row.id, files) });
  });
}

function listEntry(row: schema.StudioOutput): StudioOutputListEntry {
  const { content: _, files, ...rest } = row;
  return Object.assign(rest, { files: filesView(row.id, files) });
}

export async function getStudioOutput(
  userId: string,
  id: string,
): Promise<StudioOutputView> {
  return toView(await requireOutput(userId, id, true));
}

/**
 * A new title, from the user (made one line and cut). Only a settled output: a running
 * job writes the model's title when it finishes, which would undo the user's.
 */
export async function renameStudioOutput(
  userId: string,
  id: string,
  title: string,
): Promise<StudioOutputListEntry> {
  const existing = await requireOutput(userId, id);
  const clean = cleanText(title, MAX_TITLE);
  if (!clean) throw new StudioOutputError("Give it a title.");
  const [row] = await getDb()
    .update(studioOutput)
    .set({ title: clean })
    .where(and(eq(studioOutput.id, existing.id), inArray(studioOutput.status, SETTLED)))
    .returning();
  if (row) return listEntry(row);
  // Gone meanwhile, or (still) queued or running.
  const [current] = await getDb()
    .select({ id: studioOutput.id })
    .from(studioOutput)
    .where(eq(studioOutput.id, existing.id));
  if (!current) throw new StudioOutputNotFoundError();
  throw new StudioOutputError("It can be renamed once it's done.");
}

/**
 * A failed output, queued again with a new job (its options and sources as before),
 * within the same cap as new ones. Throws StudioOutputError for one that isn't failed.
 */
export async function retryStudioOutput(
  userId: string,
  id: string,
  limits: StudioOutputLimits = {},
): Promise<StudioOutputListEntry> {
  const existing = await requireOutput(userId, id);
  const tier = await userTier(userId);
  const maxActive = limits.maxActive ?? quotasFor(tier).maxActiveOutputs;
  // Made again, with its model calls: the user's rate and today's budget. Not the daily
  // counts of audio, video and infographics: a retry is the one asked for, failed on our side.
  if (existing.status === "failed") {
    await admitAiRequest(userId, "studio", { tier, ...limits.admit });
  }
  return getDb().transaction(async (tx) => {
    if (!(await lockNotebook(tx, existing.notebookId, userId))) {
      throw new StudioOutputNotFoundError();
    }
    // Its state first, under the notebook's lock (which settling and deleting take too):
    // one that isn't failed is refused as such, not as over the cap.
    const [current] = await tx
      .select({ status: studioOutput.status })
      .from(studioOutput)
      .where(eq(studioOutput.id, existing.id));
    if (!current) throw new StudioOutputNotFoundError();
    if (current.status !== "failed") {
      throw new StudioOutputError("Only a failed output can be tried again.");
    }
    await checkCap(tx, userId, maxActive);
    const [row] = await tx
      .update(studioOutput)
      .set({ status: "queued", progress: null, error: null })
      .where(and(eq(studioOutput.id, existing.id), eq(studioOutput.status, "failed")))
      .returning();
    if (!row) throw new StudioOutputError("Only a failed output can be tried again.");
    // The dedupe key only covers queued jobs: the failed one doesn't take this request.
    await enqueue(
      studioJobType(row.type),
      { outputId: row.id },
      { tx, dedupeKey: `studio-output:${row.id}`, maxAttempts: STUDIO_MAX_ATTEMPTS },
    );
    return listEntry(row);
  });
}

/**
 * Deletes an output; its files go after the commit. A job still working on it finds it
 * gone at its next progress step or at the end, and stores nothing.
 */
export async function deleteStudioOutput(
  userId: string,
  id: string,
  options: { storage?: Storage } = {},
): Promise<void> {
  const storage = options.storage ?? defaultStorage;
  const existing = await requireOutput(userId, id);
  const files = await getDb().transaction(async (tx) => {
    // As finishOutput: a job finishing at the same time comes before (and its files are
    // in the row deleted here) or after (and finds the output gone).
    if (!(await lockNotebook(tx, existing.notebookId, userId))) {
      throw new StudioOutputNotFoundError();
    }
    const [deleted] = await tx
      .delete(studioOutput)
      .where(eq(studioOutput.id, existing.id))
      .returning({ files: studioOutput.files });
    if (!deleted) throw new StudioOutputNotFoundError();
    return deleted.files;
  });
  await removeFiles(
    storage,
    files.map((file) => file.key),
  );
}

// After the commit, so a rollback never loses a file its row still names. A file that
// can't be removed is only logged: what named it is gone either way.
export async function removeFiles(storage: Storage, keys: string[]): Promise<void> {
  for (const key of keys) {
    // oxlint-disable-next-line no-await-in-loop -- one file after another, a few per output
    await storage.remove(key).catch((error: unknown) => {
      console.error("Could not remove a studio output's file:", error);
    });
  }
}

// --- For the output's job (./job.ts); no user, the job's payload names the output. ---

/**
 * Marks the output running (again, on a retry: progress and error start over) and returns
 * it; null when it is gone or already ready or failed.
 */
export async function startOutput(id: string): Promise<schema.StudioOutput | null> {
  const [row] = await getDb()
    .update(studioOutput)
    .set({ status: "running", progress: null, error: null })
    .where(and(eq(studioOutput.id, id), inArray(studioOutput.status, ACTIVE)))
    .returning();
  return row ?? null;
}

/** Where a running output's job is; false when the output isn't running (any more). */
export async function setProgress(
  id: string,
  progress: schema.StudioOutputProgress,
): Promise<boolean> {
  const value: schema.StudioOutputProgress = { step: progress.step.slice(0, MAX_STEP) };
  if (progress.done !== undefined) value.done = progress.done;
  if (progress.total !== undefined) value.total = progress.total;
  const rows = await getDb()
    .update(studioOutput)
    .set({ progress: value })
    .where(and(eq(studioOutput.id, id), eq(studioOutput.status, "running")))
    .returning({ id: studioOutput.id });
  return rows.length > 0;
}

export type FinishedOutput = {
  content: Record<string, unknown>;
  files?: schema.StudioOutputFile[];
  // The model's title for it (untrusted: made one line and cut); the default stays without.
  title?: string;
  // The sources the job really read, if they differ from those ticked at the start.
  sourceIds?: string[];
};

/**
 * The output is ready with its content and files. False when it's gone or settled
 * (deleted, failed by the sweep): then the caller removes the files it stored. Under the
 * notebook's lock, which deleting the notebook or the output takes too, so their files
 * are either in the row they delete or never written into it.
 */
export async function finishOutput(id: string, result: FinishedOutput): Promise<boolean> {
  const title = cleanText(result.title, MAX_TITLE);
  return getDb().transaction(async (tx) => {
    const [current] = await tx
      .select({ notebookId: studioOutput.notebookId })
      .from(studioOutput)
      .where(eq(studioOutput.id, id));
    if (!current || !(await lockNotebook(tx, current.notebookId))) return false;
    const rows = await tx
      .update(studioOutput)
      .set({
        status: "ready",
        progress: null,
        error: null,
        content: result.content,
        files: result.files ?? [],
        ...(title && { title }),
        ...(result.sourceIds && { sourceIds: result.sourceIds }),
      })
      .where(and(eq(studioOutput.id, id), inArray(studioOutput.status, ACTIVE)))
      .returning({ id: studioOutput.id });
    return rows.length > 0;
  });
}

/** The output failed with `message` (for the user); false when it isn't queued or running. */
export async function failOutput(id: string, message: string): Promise<boolean> {
  const rows = await getDb()
    .update(studioOutput)
    .set({ status: "failed", progress: null, error: message })
    .where(and(eq(studioOutput.id, id), inArray(studioOutput.status, ACTIVE)))
    .returning({ id: studioOutput.id });
  return rows.length > 0;
}
