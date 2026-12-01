import "server-only";

import { and, asc, eq, sql } from "drizzle-orm";

import { passageBlock } from "@/lib/chat/search-tool";
import { getDb, schema, type Db } from "@/lib/db";
import type { ChatCitation } from "@/lib/db/schema";
import { newBoundary } from "@/lib/ingest/summarize";

// What every studio output is made from (the spec's Studio section): the full text of
// the notebook's ticked, ready sources as numbered passages, so a studio text cites with
// the chat's [n] markers and the same citation shape. Too long for the budget, the
// sources' summaries instead, one numbered block per source (a citation of one opens the
// source, without a passage). Sources are untrusted: each block sits inside the call's
// random boundary, as the chat's passages do (the chat's own `passageBlock`).

export type StudioContextMode = "chunks" | "summaries" | "empty";

export type StudioContext = {
  // empty: no ticked ready source; the studio's buttons are disabled then.
  mode: StudioContextMode;
  // The passages for the prompt, each `<passage-{boundary}>[n] header` … `</passage-…>`.
  text: string;
  // What the text's markers can cite, by `n` (1, 2, … in the order of the text).
  passages: ChatCitation[];
  // The prompt's instructions name the tags with it.
  boundary: string;
  // The ticked ready sources; `omitted` of them are not in the text (summaries mode only:
  // their summaries didn't fit the budget either; whole sources are left out, the last
  // ones first).
  sourceCount: number;
  omitted: number;
};

export type StudioContextOptions = {
  notebookId: string;
  // About Gemini Flash's input, with room for the instructions and the output.
  budgetTokens?: number;
  // Tests fix it; otherwise a new random one per call.
  boundary?: string;
};

export const DEFAULT_BUDGET_TOKENS = 500_000;
const CHARS_PER_TOKEN = 4;

/** A rough token count: characters / 4 (Gemini's own rule of thumb for English). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

// A source without a summary (a note before its summary exists) is represented by its
// beginning, about as long as a summary may be.
const MAX_BEGINNING = 1500;
const UNTITLED = "Untitled source";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type BlockFields = {
  sourceId: string;
  title: string;
  site: string | null;
  publishedDate: string | null;
  note: string | null;
  text: string;
  page: number | null;
  pageLabel: string | null;
};

// The chat's block, so the model reads the studio's passages exactly as the chat's.
// passageBlock takes a search hit but reads only the header fields and the text.
// TODO: once the chat's code settles, narrow passageBlock's parameter to those fields.
function block(n: number, fields: BlockFields, boundary: string): string {
  return passageBlock(n, { ...fields, chunkId: "", score: 0 }, boundary);
}

const BLOCK_SEPARATOR = "\n\n";

/**
 * The context for a studio output of the notebook. The caller authorizes the notebook
 * (`requireNotebook`) first; only its ticked, ready sources are read here.
 */
export async function buildStudioContext(
  options: StudioContextOptions,
  deps: { db?: Db } = {},
): Promise<StudioContext> {
  const { notebookId, budgetTokens = DEFAULT_BUDGET_TOKENS } = options;
  if (!(budgetTokens > 0)) {
    throw new RangeError(`budgetTokens must be a positive number, got ${budgetTokens}`);
  }
  const boundary = options.boundary ?? newBoundary();
  const empty: StudioContext = {
    mode: "empty",
    text: "",
    passages: [],
    boundary,
    sourceCount: 0,
    omitted: 0,
  };
  // Postgres refuses a malformed UUID with an error; such an ID names no notebook anyway.
  if (!UUID.test(notebookId)) return empty;

  const db = deps.db ?? getDb();
  const { chunk, source } = schema;
  const usable = and(
    eq(source.notebookId, notebookId),
    eq(source.status, "ready"),
    eq(source.selected, true),
  );
  // In the order of the sources list (oldest first).
  const sources = await db
    .select({
      id: source.id,
      title: source.title,
      site: source.site,
      publishedDate: source.publishedDate,
      note: source.note,
      summary: source.summary,
      topics: source.topics,
      beginning: sql<string | null>`left(${source.markdown}, ${MAX_BEGINNING})`,
      // bigint: Bun.sql may give a string or a BigInt, Number() takes both.
      chunkChars: sql<number | string | bigint>`(
        select coalesce(sum(char_length(${chunk.text})), 0)::bigint
        from ${chunk} where ${chunk.sourceId} = ${source.id}
      )`,
    })
    .from(source)
    .where(usable)
    .orderBy(asc(source.createdAt), asc(source.id));
  if (sources.length === 0) return empty;

  const budgetChars = budgetTokens * CHARS_PER_TOKEN;
  const result = { boundary, sourceCount: sources.length };

  // The chunks' texts alone over the budget: no need to read them.
  const chunkChars = sources.reduce((total, row) => total + Number(row.chunkChars), 0);
  if (chunkChars <= budgetChars) {
    const rows = await db
      .select({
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
      .where(and(eq(chunk.notebookId, notebookId), usable))
      .orderBy(asc(source.createdAt), asc(source.id), asc(chunk.position));
    const blocks = rows.map((row, index) => block(index + 1, row, boundary));
    const text = blocks.join(BLOCK_SEPARATOR);
    if (estimateTokens(text) <= budgetTokens) {
      return {
        ...result,
        mode: "chunks",
        text,
        passages: rows.map((row, index) => ({
          n: index + 1,
          sourceId: row.sourceId,
          sourceTitle: row.title || UNTITLED,
          page: row.page,
          pageLabel: row.pageLabel,
          passage: row.text,
        })),
        omitted: 0,
      };
    }
  }

  // One block per source, whole sources only, as many as fit.
  const blocks: string[] = [];
  const passages: ChatCitation[] = [];
  let length = 0;
  for (const row of sources) {
    const n = passages.length + 1;
    const summary = row.summary?.trim() || null;
    const passage = summary ?? row.beginning ?? "";
    const topics = Array.isArray(row.topics) ? row.topics.join("; ") : "";
    const lines = summary
      ? [`Summary: ${summary}`, topics && `Topics: ${topics}`]
      : [`Beginning: ${passage}`];
    const text = lines.filter(Boolean).join("\n");
    const next = block(
      n,
      { ...row, sourceId: row.id, text, page: null, pageLabel: null },
      boundary,
    );
    const added = (blocks.length > 0 ? BLOCK_SEPARATOR.length : 0) + next.length;
    if (Math.ceil((length + added) / CHARS_PER_TOKEN) > budgetTokens) break;
    blocks.push(next);
    length += added;
    passages.push({
      n,
      sourceId: row.id,
      sourceTitle: row.title || UNTITLED,
      page: null,
      pageLabel: null,
      passage,
    });
  }
  const omitted = sources.length - passages.length;
  // Outside the budget: one short line, so the model knows the sources aren't complete.
  if (omitted > 0) {
    const more = passages.length > 0 ? "more " : "";
    const are = omitted === 1 ? "source is" : "sources are";
    blocks.push(`(${omitted} ${more}${are} left out.)`);
  }
  return {
    ...result,
    mode: "summaries",
    text: blocks.join(BLOCK_SEPARATOR),
    passages,
    omitted,
  };
}
