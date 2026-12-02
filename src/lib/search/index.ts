import "server-only";

import { and, asc, cosineDistance, desc, eq, inArray, sql } from "drizzle-orm";

import { embedQuery as defaultEmbedQuery } from "@/lib/ai";
import { MAX_SEARCH_QUERY_LENGTH } from "@/lib/chat/contract";
import { getDb, schema, type Db } from "@/lib/db";

// Hybrid search over a notebook's ticked, ready sources (the spec's Retrieval section):
// an exact vector scan and Postgres full text, each top 20, fused by Reciprocal Rank
// Fusion. Full text finds the exact names and numbers embeddings miss; vectors find
// paraphrases full text can't.

// Each ranking's depth, and RRF's k (the value of the original paper: it damps the
// weight of the first few ranks, so one list's first place can't outvote agreement).
export const RANK_DEPTH = 20;
export const RRF_K = 60;

export type SearchHit = {
  chunkId: string;
  sourceId: string;
  title: string;
  site: string | null;
  publishedDate: string | null;
  note: string | null;
  // The chunk's raw Markdown.
  text: string;
  page: number | null;
  pageLabel: string | null;
  // Where the chunk ends, when that's a later page than `page` (else null).
  endPage: number | null;
  endPageLabel: string | null;
  // A recording's time where the chunk starts (seconds), null for everything else.
  seconds: number | null;
  // The RRF score: higher is better, comparable only within one search.
  score: number;
};

export type SearchOptions = {
  notebookId: string;
  // The ticked sources, read by the caller at request time; any that aren't the
  // notebook's or aren't ready are ignored.
  sourceIds: readonly string[];
  query: string;
  limit?: number;
  abortSignal?: AbortSignal;
};

export type SearchDeps = {
  // Injectable: the mock embeddings are a bag-of-words hash, so tests of paraphrases
  // hand-make their vectors.
  embedQuery?: (
    text: string,
    options?: { abortSignal?: AbortSignal },
  ) => Promise<number[]>;
  db?: Db;
};

/**
 * The query as it is searched: well-formed (a lone surrogate, legal in a JS string but
 * not in UTF-8, becomes U+FFFD), NUL bytes out (Postgres text can't hold them), trimmed,
 * at most MAX_SEARCH_QUERY_LENGTH code points (a cut by UTF-16 units could leave half a
 * surrogate pair).
 */
export function normalizeQuery(query: string): string {
  const cleaned = query.toWellFormed().replaceAll("\0", " ").trim();
  return Array.from(cleaned).slice(0, MAX_SEARCH_QUERY_LENGTH).join("").trim();
}

/**
 * Reciprocal Rank Fusion: each list adds 1 / (k + rank) for an ID it holds (rank from 1).
 * Ties go to the better vector rank, then the better full-text rank, so the order is
 * stable.
 */
export function fuseRankings(
  vector: readonly string[],
  fullText: readonly string[],
  k = RRF_K,
): { id: string; score: number }[] {
  const entries = new Map<string, { score: number; vector: number; fullText: number }>();
  const add = (ids: readonly string[], list: "vector" | "fullText") => {
    ids.forEach((id, index) => {
      const entry = entries.get(id) ?? {
        score: 0,
        vector: Infinity,
        fullText: Infinity,
      };
      // An ID twice in one list (it can't be, from SQL) counts once, at its best rank.
      if (entry[list] !== Infinity) return;
      entry[list] = index + 1;
      entry.score += 1 / (k + index + 1);
      entries.set(id, entry);
    });
  };
  add(vector, "vector");
  add(fullText, "fullText");
  return [...entries]
    .toSorted(
      ([, a], [, b]) =>
        b.score - a.score || a.vector - b.vector || a.fullText - b.fullText,
    )
    .map(([id, entry]) => ({ id, score: entry.score }));
}

// The most hits one search returns; more would only lengthen the model's input. The
// fused list holds at most 2 * RANK_DEPTH chunks anyway.
export const MAX_LIMIT = 50;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The chunks of a notebook's ticked, ready sources that best match the query, best first.
 *
 * What the chat route (task 2.3) relies on, and what stays its job:
 * - It authorizes the notebook (`requireNotebook`) and passes the ticked source IDs it
 *   read from the database, never IDs from the client. Defense in depth here: only the
 *   notebook's sources that are ready and selected are searched (re-checked when the hits
 *   are read), and IDs that aren't UUIDs are ignored.
 * - A failing embedding call (timeout, 429, outage) rejects the whole search: there is
 *   no full-text-only fallback. The route catches it and gives the model (or the user) a
 *   failed search, not a crashed answer.
 * - An aborted `abortSignal` rejects with its reason, at the latest before the next
 *   database query.
 * - No relevance cutoff: with ready chunks, a search returns up to `limit` hits even for
 *   an unrelated query; the prompt has the model say when the passages don't cover it.
 * - Full text ANDs every word (`simple`: no stop words, no stemming), so it contributes
 *   for keyword queries ("Q3 revenue Lisbon"), rarely for whole questions: the tool's
 *   description should ask for keywords. `or`, `"…"` and `-word` work as on the web.
 * - The query is cleaned and cut to MAX_SEARCH_QUERY_LENGTH here (`normalizeQuery`);
 *   `limit` must be an integer from 0 to MAX_LIMIT (a RangeError otherwise).
 */
export async function searchChunks(
  options: SearchOptions,
  deps: SearchDeps = {},
): Promise<SearchHit[]> {
  const { notebookId, abortSignal } = options;
  abortSignal?.throwIfAborted();
  const limit = options.limit ?? 8;
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_LIMIT) {
    throw new RangeError(`limit must be an integer from 0 to ${MAX_LIMIT}, got ${limit}`);
  }
  const query = normalizeQuery(options.query);
  // Postgres refuses a malformed UUID with an error; such an ID names no source anyway.
  const requested = [...new Set(options.sourceIds)].filter((id) => UUID.test(id));
  if (query === "" || requested.length === 0 || limit === 0 || !UUID.test(notebookId)) {
    return [];
  }

  const db = deps.db ?? getDb();
  const { chunk, source } = schema;
  const searchable = and(
    eq(source.notebookId, notebookId),
    eq(source.status, "ready"),
    eq(source.selected, true),
  );

  // The searchable ones first: without any, there is nothing to search and the query
  // isn't embedded (a model call, later on the user's budget).
  const ready = await db
    .select({ id: source.id })
    .from(source)
    .where(and(searchable, inArray(source.id, requested)));
  if (ready.length === 0) return [];
  abortSignal?.throwIfAborted();
  const sourceIds = ready.map((row) => row.id);
  // Both rankings filter through the btree on (notebook_id, source_id): other notebooks'
  // chunks are never read. No vector index, so the vector ranking is an exact scan of
  // these rows.
  const scope = and(eq(chunk.notebookId, notebookId), inArray(chunk.sourceId, sourceIds));

  // Rank 0 means no matching word: a query of negations alone (`-foo`) matches every
  // chunk without it, which says nothing about relevance.
  const tsquery = sql`websearch_to_tsquery('simple', ${query})`;
  const rank = sql`ts_rank_cd(${chunk.tsv}, ${tsquery})`;
  const fullTextRanking = db
    .select({ id: chunk.id })
    .from(chunk)
    .where(and(scope, sql`${chunk.tsv} @@ ${tsquery}`, sql`${rank} > 0`))
    .orderBy(desc(rank), asc(chunk.id))
    .limit(RANK_DEPTH);

  const embed = deps.embedQuery ?? defaultEmbedQuery;
  const vectorRanking = embed(query, { abortSignal }).then((embedding) => {
    abortSignal?.throwIfAborted();
    return db
      .select({ id: chunk.id })
      .from(chunk)
      .where(scope)
      .orderBy(cosineDistance(chunk.embedding, embedding), asc(chunk.id))
      .limit(RANK_DEPTH);
  });

  const [vectorRows, fullTextRows] = await Promise.all([vectorRanking, fullTextRanking]);
  const fused = fuseRankings(
    vectorRows.map((row) => row.id),
    fullTextRows.map((row) => row.id),
  );
  if (fused.length === 0) return [];
  abortSignal?.throwIfAborted();

  // All candidates, then the first `limit` still searchable: a source retried or
  // unticked since the first query drops out, and the next candidates fill its places.
  const rows = await db
    .select({
      chunkId: chunk.id,
      sourceId: chunk.sourceId,
      title: source.title,
      site: source.site,
      publishedDate: source.publishedDate,
      note: source.note,
      text: chunk.text,
      page: chunk.page,
      pageLabel: chunk.pageLabel,
      endPage: chunk.endPage,
      endPageLabel: chunk.endPageLabel,
      seconds: chunk.startSeconds,
    })
    .from(chunk)
    .innerJoin(source, eq(source.id, chunk.sourceId))
    .where(
      and(
        eq(chunk.notebookId, notebookId),
        inArray(
          chunk.id,
          fused.map((hit) => hit.id),
        ),
        searchable,
      ),
    );
  const byId = new Map(rows.map((row) => [row.chunkId, row]));
  return fused
    .flatMap(({ id, score }) => {
      const row = byId.get(id);
      if (!row) return [];
      const spans = row.page !== null && row.endPage !== null && row.endPage > row.page;
      return [
        {
          ...row,
          endPage: spans ? row.endPage : null,
          endPageLabel: spans ? row.endPageLabel : null,
          score,
        },
      ];
    })
    .slice(0, limit);
}
