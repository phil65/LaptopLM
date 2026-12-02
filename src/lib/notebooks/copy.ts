import "server-only";

import { and, eq, getTableColumns, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { getDb, schema } from "@/lib/db";
import { summarizeWhenSettled } from "@/lib/ingest/queue";
import type { Tx } from "@/lib/jobs/queue";

import { NotFoundError, parseNotebookId, readableBy } from "./access";
import { checkNotebookQuota, type NotebookQuotaOptions } from "./queries";

// "Make a copy" (the spec's Example notebook): a notebook the user may read (an example,
// or their own) becomes a new notebook of theirs, with its ready sources, their chunks
// and embeddings, the notebook summary and the ready notes. No chat history, no studio
// outputs (their files and source lists would need their own copies). No model call and
// no job: rows are copied by INSERT ... SELECT inside the database.
//
// Files: a copied source names the same storage key as the original's. Nothing ever
// writes to a stored file, and a file is removed only once no source names it any more
// (removeUnreferencedFiles, src/lib/sources/queries.ts), so deleting the copy never
// deletes the example's files, and rebuilding the example (the seed's --reset) leaves the
// copies' files. Copying them instead would cost the copy's time and every guest's copy
// another few megabytes of PDFs, for bytes that never change.

// The columns copied as they are: all but the ones the copy sets itself and the generated
// ones (the database computes those). From the schema, so a column added later is copied
// too.
function copiedColumns(table: PgTable, own: readonly string[]): string[] {
  return Object.values(getTableColumns(table))
    .filter((column) => column.generated === undefined && !own.includes(column.name))
    .map((column) => column.name);
}

function names(columns: readonly string[], alias?: string): SQL {
  return sql.join(
    columns.map((column) =>
      alias === undefined
        ? sql.identifier(column)
        : sql`${sql.identifier(alias)}.${sql.identifier(column)}`,
    ),
    sql`, `,
  );
}

const SOURCE_COLUMNS = copiedColumns(schema.source, ["id", "notebook_id", "updated_at"]);
const CHUNK_COLUMNS = copiedColumns(schema.chunk, ["id", "source_id", "notebook_id"]);
const NOTE_COLUMNS = copiedColumns(schema.note, [
  "id",
  "notebook_id",
  "source_id",
  "updated_at",
]);

/**
 * Copies the notebook into a new one of the user's, in one transaction, within the
 * user's notebook quota as a new notebook is (a LimitError over it). Throws NotFoundError
 * for a notebook the user can't read. No model calls, so nothing of the budget.
 */
export function copyNotebook(
  userId: string,
  id: string,
  options: NotebookQuotaOptions = {},
): Promise<schema.Notebook> {
  return getDb().transaction(async (tx) => {
    await checkNotebookQuota(tx, userId, options);
    return copyNotebookInto(tx, userId, id);
  });
}

/** The copy itself, inside the caller's transaction. */
export async function copyNotebookInto(
  tx: Tx,
  userId: string,
  id: string,
): Promise<schema.Notebook> {
  const { notebook } = schema;
  // Held shared until the commit: deleting the original or one of its sources (both lock
  // its row for update) waits, so its files are named by the copy's rows before that
  // delete looks whether anyone still uses them. Copies of the same example don't wait
  // for each other.
  const [original] = await tx
    .select()
    .from(notebook)
    .where(and(eq(notebook.id, parseNotebookId(id)), readableBy(userId)))
    .for("share");
  if (!original) throw new NotFoundError();

  const summarized = original.summaryStatus === "ready";
  const [copy] = await tx
    .insert(notebook)
    .values({
      ownerId: userId,
      title: original.title,
      emoji: original.emoji,
      // Made from the same ready sources the copy gets (its basis is of their content,
      // not their IDs, so a later run still recognizes them).
      summary: summarized ? original.summary : null,
      suggestedQuestions: summarized ? original.suggestedQuestions : [],
      summaryStatus: summarized ? "ready" : "none",
      summaryBasis: summarized ? original.summaryBasis : null,
    })
    .returning();

  // One statement: the map gives each ready source a new ID (MATERIALIZED: evaluated
  // once, so every reference sees the same IDs), and the sources, their chunks and the
  // notes are inserted from it. The foreign keys are checked at the statement's end, when
  // the new sources exist. Dates are kept: the lists are ordered by them.
  const from = original.id;
  const to = copy!.id;
  const copied = await tx.execute<{ sources: number }>(sql`
    WITH map AS MATERIALIZED (
      SELECT id AS old_id, gen_random_uuid() AS new_id
      FROM source
      WHERE notebook_id = ${from} AND status = 'ready'
    ),
    sources AS (
      INSERT INTO source (id, notebook_id, ${names(SOURCE_COLUMNS)})
      SELECT map.new_id, ${to}, ${names(SOURCE_COLUMNS, "s")}
      FROM source s JOIN map ON map.old_id = s.id
      RETURNING 1
    ),
    chunks AS (
      INSERT INTO chunk (source_id, notebook_id, ${names(CHUNK_COLUMNS)})
      SELECT map.new_id, ${to}, ${names(CHUNK_COLUMNS, "c")}
      FROM chunk c JOIN map ON map.old_id = c.source_id
      RETURNING 1
    ),
    notes AS (
      INSERT INTO note (notebook_id, source_id, ${names(NOTE_COLUMNS)})
      SELECT ${to}, map.new_id, ${names(NOTE_COLUMNS, "n")}
      FROM note n LEFT JOIN map ON map.old_id = n.source_id
      WHERE n.notebook_id = ${from} AND n.status = 'ready'
      RETURNING 1
    )
    SELECT
      (SELECT count(*) FROM sources)::int AS sources,
      (SELECT count(*) FROM chunks)::int AS chunks,
      (SELECT count(*) FROM notes)::int AS notes
  `);
  const sources = copied[0]?.sources ?? 0;
  // The original's summary was still to come: the copy gets its own once settled.
  if (!summarized && sources > 0) await summarizeWhenSettled(tx, to);
  return copy!;
}
