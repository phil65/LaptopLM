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
 * The query as it is searched: NUL bytes out (Postgres text can't hold them), trimmed,
 * at most MAX_SEARCH_QUERY_LENGTH code points (a cut by UTF-16 units could leave half a
 * surrogate pair, which isn't valid UTF-8).
 */
export function normalizeQuery(query: string): string {
  const cleaned = query.replaceAll("\0", " ").trim();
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

export async function searchChunks(
  options: SearchOptions,
  deps: SearchDeps = {},
): Promise<SearchHit[]> {
  const { notebookId, abortSignal } = options;
  const limit = Math.max(0, Math.floor(options.limit ?? 8));
  const query = normalizeQuery(options.query);
  const requested = [...new Set(options.sourceIds)];
  if (query === "" || requested.length === 0 || limit === 0) return [];

  const db = deps.db ?? getDb();
  const { chunk, source } = schema;

  // The ready ones first: without any, there is nothing to search and the query isn't
  // embedded (a model call, later on the user's budget).
  const ready = await db
    .select({ id: source.id })
    .from(source)
    .where(
      and(
        eq(source.notebookId, notebookId),
        inArray(source.id, requested),
        eq(source.status, "ready"),
      ),
    );
  if (ready.length === 0) return [];
  const sourceIds = ready.map((row) => row.id);
  // Both rankings filter through the btree on (notebook_id, source_id): other notebooks'
  // chunks are never read. No vector index, so the vector ranking is an exact scan of
  // these rows.
  const scope = and(eq(chunk.notebookId, notebookId), inArray(chunk.sourceId, sourceIds));

  const tsquery = sql`websearch_to_tsquery('simple', ${query})`;
  const fullTextRanking = db
    .select({ id: chunk.id })
    .from(chunk)
    .where(and(scope, sql`${chunk.tsv} @@ ${tsquery}`))
    .orderBy(desc(sql`ts_rank_cd(${chunk.tsv}, ${tsquery})`), asc(chunk.id))
    .limit(RANK_DEPTH);

  const embed = deps.embedQuery ?? defaultEmbedQuery;
  const vectorRanking = embed(query, { abortSignal }).then((embedding) =>
    db
      .select({ id: chunk.id })
      .from(chunk)
      .where(scope)
      .orderBy(cosineDistance(chunk.embedding, embedding), asc(chunk.id))
      .limit(RANK_DEPTH),
  );

  const [vectorRows, fullTextRows] = await Promise.all([vectorRanking, fullTextRanking]);
  const fused = fuseRankings(
    vectorRows.map((row) => row.id),
    fullTextRows.map((row) => row.id),
  ).slice(0, limit);
  if (fused.length === 0) return [];

  // The source's state is checked again: one retried meanwhile has left the ready set.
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
        eq(source.status, "ready"),
      ),
    );
  const byId = new Map(rows.map((row) => [row.chunkId, row]));
  return fused.flatMap(({ id, score }) => {
    const row = byId.get(id);
    return row ? [{ ...row, score }] : [];
  });
}
