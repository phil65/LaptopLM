import "server-only";

import { and, eq, inArray, ne } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";
import { summarizeWhenSettled } from "@/lib/ingest/queue";
import { EXAMPLE_OWNER_ID, lockNotebook, NotFoundError } from "@/lib/notebooks/access";
import { deleteNotebook } from "@/lib/notebooks/queries";
import { createNote, deleteNote, getNote, updateNote } from "@/lib/notes/queries";
import { createFileSource } from "@/lib/sources/files";
import {
  addTextSource,
  addUrlSources,
  removeSource,
  renameSource,
  retrySource,
  setSourceNote,
} from "@/lib/sources/queries";
import type { Storage } from "@/lib/storage";
import { reportResponse, type ReportDeps, type ReportType } from "@/lib/studio/reports";
import type { CreateStudioOutputInput } from "@/lib/studio-outputs/options";
import {
  createStudioOutput,
  deleteStudioOutput,
  StudioOutputError,
} from "@/lib/studio-outputs/queries";
import { LimitError } from "@/lib/usage/errors";

import type { ExampleNotebook, ExampleSource } from "./definitions";

// The example notebooks' seed (scripts/seed-examples.ts is its command line). It writes
// as the examples' owner through the same queries the app uses, so sources are ingested
// by the worker through the normal job queue. Idempotent: run again, it adds what's
// missing, retries what failed, removes what the definition dropped and keeps the rest;
// `reset` rebuilds a notebook from scratch.

export type SeedDeps = {
  storage?: Storage;
  // A PDF from a site that refuses plain fetches; throws when it can't.
  download: (url: string) => Promise<Uint8Array>;
  // The same PDF from the local files folder, null if it isn't there.
  localFile: (fileName: string) => Promise<Uint8Array | null>;
  // A file of this repository, as text.
  repoFile: (path: string) => Promise<string>;
  log: (line: string) => void;
};

export type SeedResult = {
  notebookId: string;
  added: string[];
  retried: string[];
  removed: string[];
  kept: number;
  // Sources that couldn't be added (a PDF neither downloaded nor in the files folder).
  missing: string[];
};

// Room for every example's sources whatever the app's limits are (the seed is the
// operator, not a user).
const LIMITS = { maxSources: 200, maxUrls: 200 };
const UPLOAD_LIMITS = { maxSources: 200, maxBytes: 200 * 1024 * 1024 };

/** The examples' owner: a user row without an account, so nobody can sign in as it. */
export async function ensureExampleOwner(): Promise<void> {
  const now = new Date();
  await getDb()
    .insert(schema.user)
    .values({
      id: EXAMPLE_OWNER_ID,
      name: "LaptopLM examples",
      // A reserved domain (RFC 2606): no mail, and no OAuth provider verifies it.
      email: "examples@laptoplm.invalid",
      emailVerified: false,
      isAnonymous: false,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: schema.user.id });
}

type Row = Pick<
  schema.Source,
  "id" | "kind" | "status" | "title" | "originalUrl" | "note" | "createdAt"
>;

// How a definition and a row find each other: a URL by the URL as added, a file or a
// text by its title (the seed sets it; ingestion keeps a file's or a text's title).
function keyOf(source: ExampleSource): string {
  switch (source.type) {
    case "url":
      return `url ${source.url}`;
    case "pdf":
      return `file ${source.title}`;
    case "repo":
      return `text ${source.title}`;
  }
}

function rowKey(row: Row): string {
  return row.kind === "url" ? `url ${row.originalUrl}` : `${row.kind} ${row.title}`;
}

function label(source: ExampleSource): string {
  return source.type === "url" ? source.url : source.title;
}

async function sourceRows(notebookId: string): Promise<Row[]> {
  const { source } = schema;
  return getDb()
    .select({
      id: source.id,
      kind: source.kind,
      status: source.status,
      title: source.title,
      originalUrl: source.originalUrl,
      note: source.note,
      createdAt: source.createdAt,
    })
    .from(source)
    .where(and(eq(source.notebookId, notebookId), ne(source.kind, "note")))
    .orderBy(source.createdAt, source.id);
}

// The notebook with the definition's ID, title and emoji; refuses an ID someone else's
// notebook has.
async function ensureNotebook(example: ExampleNotebook): Promise<void> {
  const { notebook } = schema;
  const [row] = await getDb()
    .insert(notebook)
    .values({
      id: example.id,
      ownerId: EXAMPLE_OWNER_ID,
      title: example.title,
      emoji: example.emoji,
    })
    .onConflictDoUpdate({
      target: notebook.id,
      set: { title: example.title, emoji: example.emoji },
      setWhere: eq(notebook.ownerId, EXAMPLE_OWNER_ID),
    })
    .returning({ id: notebook.id });
  if (!row) throw new Error(`Notebook ${example.id} belongs to someone else`);
}

// Markdown images point at files the repository has and the app doesn't (and the
// research's screenshots are Google's UI): out.
function repoText(markdown: string): string {
  return markdown.replaceAll(/!\[[^\]]*\]\([^)]*\)/g, "");
}

async function pdfBytes(
  source: Extract<ExampleSource, { type: "pdf" }>,
  deps: SeedDeps,
): Promise<Uint8Array | null> {
  try {
    return await deps.download(source.url);
  } catch (error) {
    deps.log(`  download failed (${String(error)}), looking for ${source.fileName}`);
    return deps.localFile(source.fileName);
  }
}

// Adds one source; null when its file can't be had.
async function add(
  example: ExampleNotebook,
  source: ExampleSource,
  deps: SeedDeps,
): Promise<string | null> {
  switch (source.type) {
    case "url": {
      const [row] = await addUrlSources(
        EXAMPLE_OWNER_ID,
        example.id,
        [source.url],
        LIMITS,
      );
      return row!.id;
    }
    case "repo": {
      const row = await addTextSource(
        EXAMPLE_OWNER_ID,
        example.id,
        { title: source.title, text: repoText(await deps.repoFile(source.path)) },
        LIMITS,
      );
      return row.id;
    }
    case "pdf": {
      const bytes = await pdfBytes(source, deps);
      if (!bytes) return null;
      // The upload route's own path: the same checks (type sniffed from the bytes, size).
      const form = new FormData();
      form.append(
        "file",
        new File([bytes as Uint8Array<ArrayBuffer>], source.fileName, {
          type: "application/pdf",
        }),
      );
      const request = new Request("http://seed.invalid/upload", {
        method: "POST",
        body: form,
      });
      const row = await createFileSource(EXAMPLE_OWNER_ID, example.id, request, {
        ...UPLOAD_LIMITS,
        storage: deps.storage,
      });
      // Its file name's title until here; the definition's from now on (the key).
      await renameSource(EXAMPLE_OWNER_ID, row.id, source.title);
      return row.id;
    }
  }
}

/**
 * Brings one example notebook in line with its definition: the owner and the notebook,
 * then its sources and notes. Doesn't wait for ingestion (waitUntilSettled does).
 */
export async function seedExample(
  example: ExampleNotebook,
  deps: SeedDeps,
  options: { reset?: boolean } = {},
): Promise<SeedResult> {
  await ensureExampleOwner();
  if (options.reset) {
    try {
      // Its files go only where no copy still names them (src/lib/notebooks/copy.ts).
      await deleteNotebook(EXAMPLE_OWNER_ID, example.id, { storage: deps.storage });
      deps.log(`${example.slug}: deleted for a fresh start`);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
  }
  await ensureNotebook(example);
  const result: SeedResult = {
    notebookId: example.id,
    added: [],
    retried: [],
    removed: [],
    kept: 0,
    missing: [],
  };

  const rows = await sourceRows(example.id);
  // Each definition's row, if it has one (a ready one first, if a crash ever left two).
  const claimed = new Set<string>();
  const matches = example.sources.map((source) => {
    const key = keyOf(source);
    const candidates = rows.filter((row) => rowKey(row) === key && !claimed.has(row.id));
    const row = candidates.find((item) => item.status === "ready") ?? candidates[0];
    if (row) claimed.add(row.id);
    return row;
  });
  // What the definition dropped goes first: a source added again under a new title (or
  // left under its file name by a crash) would otherwise be refused by ingestion as a
  // duplicate of the old row, which is about to go.
  for (const row of rows) {
    if (claimed.has(row.id)) continue;
    // oxlint-disable-next-line no-await-in-loop -- few, one after another
    await removeSource(EXAMPLE_OWNER_ID, row.id, { storage: deps.storage });
    result.removed.push(row.kind === "url" ? (row.originalUrl ?? row.title) : row.title);
  }
  for (const [index, source] of example.sources.entries()) {
    const row = matches[index];
    let id: string | null;
    if (row) {
      id = row.id;
      if (row.status === "failed") {
        // oxlint-disable-next-line no-await-in-loop -- one source after another, in the definition's order
        await retrySource(EXAMPLE_OWNER_ID, row.id);
        result.retried.push(label(source));
      } else {
        result.kept++;
      }
    } else {
      // oxlint-disable-next-line no-await-in-loop -- the list's order is the sources panel's
      id = await add(example, source, deps);
      if (id === null) {
        result.missing.push(label(source));
        continue;
      }
      result.added.push(label(source));
    }
    // A remark such as "advertorial" goes in before ingestion: the notebook summary
    // reads it.
    const note = source.note ?? "";
    if ((row?.note ?? "") !== note) {
      // oxlint-disable-next-line no-await-in-loop -- as above
      await setSourceNote(EXAMPLE_OWNER_ID, id, note);
    }
  }

  await seedNotes(example, result);
  await resummarizeIfFailed(example.id);
  return result;
}

// A notebook summary that failed (a model error) is asked for again; one still to come
// (sources pending) follows them anyway.
async function resummarizeIfFailed(notebookId: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    if (!(await lockNotebook(tx, notebookId))) return;
    const [row] = await tx
      .select({ status: schema.notebook.summaryStatus })
      .from(schema.notebook)
      .where(eq(schema.notebook.id, notebookId));
    if (row?.status === "failed") await summarizeWhenSettled(tx, notebookId);
  });
}

// The definition's notes, by title: missing ones written, changed ones updated, ones whose
// indexing failed retried, other hand-written ones deleted. Studio notes (reports) stay.
async function seedNotes(example: ExampleNotebook, result: SeedResult): Promise<void> {
  const { note } = schema;
  const existing = await getDb()
    .select({ id: note.id, title: note.title })
    .from(note)
    .where(and(eq(note.notebookId, example.id), eq(note.kind, "manual")));
  const kept = new Set<string>();
  for (const wanted of example.notes) {
    const found = existing.find(
      (item) => item.title === wanted.title && !kept.has(item.id),
    );
    if (!found) {
      // oxlint-disable-next-line no-await-in-loop -- one note after another
      await createNote(EXAMPLE_OWNER_ID, example.id, wanted);
      continue;
    }
    kept.add(found.id);
    // oxlint-disable-next-line no-await-in-loop -- as above
    const current = await getNote(EXAMPLE_OWNER_ID, found.id);
    if (current.markdown !== wanted.markdown) {
      // oxlint-disable-next-line no-await-in-loop -- as above
      await updateNote(EXAMPLE_OWNER_ID, found.id, { markdown: wanted.markdown });
    } else if (current.indexStatus === "failed" && current.sourceId) {
      // oxlint-disable-next-line no-await-in-loop -- as above
      await retrySource(EXAMPLE_OWNER_ID, current.sourceId);
      result.retried.push(`note: ${wanted.title}`);
    }
  }
  for (const item of existing) {
    // oxlint-disable-next-line no-await-in-loop -- few
    if (!kept.has(item.id)) await deleteNote(EXAMPLE_OWNER_ID, item.id);
  }
}

export type Progress = {
  ready: number;
  pending: number;
  failed: { title: string; error: string | null }[];
  summary: schema.Notebook["summaryStatus"];
  // Studio outputs still being made, and the titles of those that failed.
  outputs: number;
  failedOutputs: string[];
};

/** Where the notebook's ingestion is, for waiting on it. */
export async function progress(notebookId: string): Promise<Progress> {
  const { source, notebook, studioOutput } = schema;
  const rows = await getDb()
    .select({ status: source.status, title: source.title, error: source.error })
    .from(source)
    .where(eq(source.notebookId, notebookId));
  const [book] = await getDb()
    .select({ summary: notebook.summaryStatus })
    .from(notebook)
    .where(eq(notebook.id, notebookId));
  const outputs = await getDb()
    .select({ status: studioOutput.status, title: studioOutput.title })
    .from(studioOutput)
    .where(
      and(
        eq(studioOutput.notebookId, notebookId),
        inArray(studioOutput.status, ["queued", "running", "failed"]),
      ),
    );
  return {
    ready: rows.filter((row) => row.status === "ready").length,
    pending: rows.filter((row) => row.status === "queued" || row.status === "processing")
      .length,
    failed: rows
      .filter((row) => row.status === "failed")
      .map((row) => ({ title: row.title, error: row.error })),
    summary: book?.summary ?? "none",
    outputs: outputs.filter((output) => output.status !== "failed").length,
    failedOutputs: outputs
      .filter((output) => output.status === "failed")
      .map((output) => output.title),
  };
}

export function isSettled(state: Progress): boolean {
  return state.pending === 0 && state.summary !== "pending" && state.outputs === 0;
}

/**
 * Waits until every source (and note) is ingested or failed, the notebook summary is
 * written and no studio output is being made: the worker does the work. False on timeout.
 */
export async function waitUntilSettled(
  notebookId: string,
  options: {
    timeoutMs: number;
    pollMs?: number;
    log?: (line: string) => void;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<boolean> {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + options.timeoutMs;
  let last = "";
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- polling, one look after another
    const state = await progress(notebookId);
    const line =
      `${state.ready} ready, ${state.pending} pending, ${state.failed.length} failed, ` +
      `summary ${state.summary}` +
      (state.outputs > 0 ? `, ${state.outputs} studio outputs in progress` : "");
    if (line !== last) options.log?.(`  ${line}`);
    last = line;
    if (isSettled(state)) return true;
    if (Date.now() >= deadline) return false;
    // oxlint-disable-next-line no-await-in-loop -- as above
    await sleep(options.pollMs ?? 5000);
  }
}

/**
 * Once ingested: a URL's definition title over its page's own (renaming earlier would be
 * undone by the ingestion, which takes the page's title).
 */
export async function applyTitles(example: ExampleNotebook): Promise<void> {
  const rows = await sourceRows(example.id);
  for (const source of example.sources) {
    if (source.type !== "url" || source.title === undefined) continue;
    const row = rows.find(
      (item) => rowKey(item) === keyOf(source) && item.status === "ready",
    );
    if (row && row.title !== source.title) {
      // oxlint-disable-next-line no-await-in-loop -- one after another
      await renameSource(EXAMPLE_OWNER_ID, row.id, source.title);
    }
  }
}

export type SeededStudioType = "audio" | "mind_map" | "quiz" | "presentation";

/** What `--studio` makes for each example (exploration F1); none without the flag. */
export const SEEDED_STUDIO_TYPES: readonly SeededStudioType[] = [
  "audio",
  "mind_map",
  "quiz",
  "presentation",
];

/**
 * Writes the example's studio report of this type (a briefing doc) into its notes, as the
 * studio's report route does, unless it has a ready one; a failed one is deleted first
 * (visitors can't). Costs a model call, so only with --studio. Null when written, else
 * why not.
 */
export async function seedReport(
  example: ExampleNotebook,
  type: ReportType,
  deps: ReportDeps = {},
): Promise<string | null> {
  const { note } = schema;
  const existing = await getDb()
    .select({ id: note.id, status: note.status })
    .from(note)
    .where(
      and(
        eq(note.notebookId, example.id),
        eq(note.kind, "studio"),
        eq(note.studioType, type),
      ),
    );
  if (existing.some((row) => row.status === "ready")) return null;
  for (const failed of existing) {
    // oxlint-disable-next-line no-await-in-loop -- one after another
    await deleteNote(EXAMPLE_OWNER_ID, failed.id);
  }
  const response = await reportResponse(
    EXAMPLE_OWNER_ID,
    example.id,
    new Request("http://seed.invalid/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type }),
    }),
    deps,
  );
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { message?: string } | null;
    return `${type}: ${body?.message ?? `HTTP ${response.status}`}`;
  }
  // The stream writes the note as it goes; read to its end, the note is settled.
  await response.text();
  const written = await getDb()
    .select({ id: note.id, status: note.status })
    .from(note)
    .where(
      and(
        eq(note.notebookId, example.id),
        eq(note.kind, "studio"),
        eq(note.studioType, type),
      ),
    );
  if (written.some((row) => row.status === "ready")) return null;
  // Failed while streaming: gone again, visitors would see it and couldn't remove it.
  for (const failed of written) {
    // oxlint-disable-next-line no-await-in-loop -- one after another
    await deleteNote(EXAMPLE_OWNER_ID, failed.id);
  }
  return `${type}: the report couldn't be written`;
}

/**
 * Starts the studio outputs of these types that the notebook has none of (ready or in
 * progress), from all its ready sources; a failed one of the type goes first (visitors
 * can't delete it). They cost model calls: the command line asks for them (--studio).
 * Refusals (no ready source, the day's budget) come back as messages.
 */
export async function seedStudio(
  example: ExampleNotebook,
  types: readonly SeededStudioType[],
  options: { storage?: Storage } = {},
): Promise<{ started: SeededStudioType[]; refused: string[] }> {
  const { studioOutput } = schema;
  const existing = await getDb()
    .select({ id: studioOutput.id, type: studioOutput.type, status: studioOutput.status })
    .from(studioOutput)
    .where(eq(studioOutput.notebookId, example.id));
  const started: SeededStudioType[] = [];
  const refused: string[] = [];
  for (const type of types) {
    const mine = existing.filter((row) => row.type === type);
    if (mine.some((row) => row.status !== "failed")) continue;
    for (const failed of mine) {
      // oxlint-disable-next-line no-await-in-loop -- one after another
      await deleteStudioOutput(EXAMPLE_OWNER_ID, failed.id, options);
    }
    try {
      // oxlint-disable-next-line no-await-in-loop -- one after another
      await createStudioOutput(
        EXAMPLE_OWNER_ID,
        example.id,
        // Both start with their defaults (no required option).
        { type, options: {} } as CreateStudioOutputInput,
        { maxActive: 100 },
      );
      started.push(type);
    } catch (error) {
      if (!(error instanceof StudioOutputError || error instanceof LimitError))
        throw error;
      refused.push(`${type}: ${error.message}`);
    }
  }
  return { started, refused };
}
