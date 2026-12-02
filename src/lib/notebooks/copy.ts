import "server-only";

import { and, count, eq, getTableColumns, ne, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { getDb, schema } from "@/lib/db";
import { summarizeWhenSettled } from "@/lib/ingest/queue";
import type { Tx } from "@/lib/jobs/queue";
import {
  DAY_MS,
  quotasFor,
  takeQuota,
  userTier,
  withSignInHint,
} from "@/lib/usage/limits";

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
// Citations are copied too, each pointing at its source's copy (below).
const NOTE_COLUMNS = copiedColumns(schema.note, [
  "id",
  "notebook_id",
  "source_id",
  "citations",
  "updated_at",
]);

export type CopyOptions = NotebookQuotaOptions & { copiesPerDay?: number };

/**
 * Copies the notebook into a new one of the user's, in one transaction, within the
 * user's notebook quota as a new notebook is, and their copies a day (a LimitError over
 * either). Throws NotFoundError for a notebook the user can't read. No model calls, so
 * nothing of the budget; but every chunk and its embedding are written again, so a
 * delete-and-copy loop is bounded by the daily count (security review AUTH-4).
 */
export function copyNotebook(
  userId: string,
  id: string,
  options: CopyOptions = {},
): Promise<schema.Notebook> {
  return getDb().transaction(async (tx) => {
    await checkNotebookQuota(tx, userId, options);
    const tier = await userTier(userId, tx);
    const max = options.copiesPerDay ?? quotasFor(tier).copiesPerDay;
    const noun = max === 1 ? "copy" : "copies";
    // Counted in the copy's transaction: a copy of a notebook that isn't found isn't.
    await takeQuota(
      userId,
      "copy",
      {
        max,
        windowMs: DAY_MS,
        message: withSignInHint(`You can make ${max} ${noun} a day.`, tier),
      },
      tx,
    );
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

  // The summary goes along if the sources it's made of do (the ready ones, notes aside;
  // one that's ready while its last source was just removed doesn't).
  const [summarizedSources] = await tx
    .select({ count: count() })
    .from(schema.source)
    .where(
      and(
        eq(schema.source.notebookId, original.id),
        eq(schema.source.status, "ready"),
        ne(schema.source.kind, "note"),
      ),
    );
  const summarized =
    original.summaryStatus === "ready" && (summarizedSources?.count ?? 0) > 0;
  const [copy] = await tx
    .insert(notebook)
    .values({
      ownerId: userId,
      title: original.title,
      emoji: original.emoji,
      // How its chat answers ("Configure chat") is part of the notebook.
      chatSettings: original.chatSettings,
      // Made from the same ready sources the copy gets. Its basis names their IDs, which
      // the copy's differ from: none, so the next run (once the sources change) writes
      // the copy's own.
      summary: summarized ? original.summary : null,
      suggestedQuestions: summarized ? original.suggestedQuestions : [],
      summaryStatus: summarized ? "ready" : "none",
      summaryBasis: null,
    })
    .returning();

  // One statement: the map gives each ready source a new ID (MATERIALIZED: evaluated
  // once, so every reference sees the same IDs), and the sources, their chunks and the
  // notes are inserted from it. The foreign keys are checked at the statement's end, when
  // the new sources exist. Dates are kept: the lists are ordered by them. A note comes
  // only with its indexed source (a copy without one would never be indexed: no job is
  // queued here); its citations point at their sources' copies (one whose source wasn't
  // copied keeps the original's ID, as a citation of a removed source does).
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
      INSERT INTO note (notebook_id, source_id, citations, ${names(NOTE_COLUMNS)})
      SELECT ${to}, map.new_id,
        (
          SELECT coalesce(
            jsonb_agg(
              CASE WHEN cited.new_id IS NULL THEN e.citation
              ELSE jsonb_set(e.citation, '{sourceId}', to_jsonb(cited.new_id::text)) END
              ORDER BY e.position
            ),
            '[]'::jsonb
          )
          FROM jsonb_array_elements(n.citations) WITH ORDINALITY AS e(citation, position)
          LEFT JOIN map cited ON cited.old_id::text = e.citation ->> 'sourceId'
        ),
        ${names(NOTE_COLUMNS, "n")}
      FROM note n JOIN map ON map.old_id = n.source_id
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
