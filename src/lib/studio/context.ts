import "server-only";

import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { passageBlock } from "@/lib/chat/search-tool";
import { getDb, schema, type Db } from "@/lib/db";
import type { Tx } from "@/lib/jobs/queue";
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
  seconds: number | null;
};

// The chat's block, so the model reads the studio's passages exactly as the chat's.
// passageBlock takes a search hit but reads only the header fields and the text.
// TODO: once the chat's code settles, narrow passageBlock's parameter to those fields.
function block(n: number, fields: BlockFields, boundary: string): string {
  return passageBlock(
    n,
    { ...fields, chunkId: "", score: 0, endPage: null, endPageLabel: null },
    boundary,
  );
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
  // One snapshot for both reads: a source ticked, unticked or finished between them
  // would otherwise be counted by one and not the other (and a newly ticked large one
  // read without the budget check).
  return db.transaction(
    (tx) => assemble(tx, { notebookId, budgetTokens, boundary }, empty),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

type SourceRow = {
  id: string;
  title: string;
  site: string | null;
  publishedDate: string | null;
  note: string | null;
  summary: string | null;
  topics: string[];
  beginning: string | null;
  chunkCount: number | string | bigint;
  chunkChars: number | string | bigint;
};

// A source as one block: its summary and topics, or without a summary its beginning.
function summaryBlock(
  n: number,
  row: SourceRow,
  boundary: string,
): { block: string; passage: ChatCitation } {
  const summary = row.summary?.trim() || null;
  const passage = summary ?? row.beginning ?? "";
  const topics = Array.isArray(row.topics) ? row.topics.join("; ") : "";
  const lines = summary
    ? [`Summary: ${summary}`, topics && `Topics: ${topics}`]
    : [`Beginning: ${passage}`];
  const text = lines.filter(Boolean).join("\n");
  return {
    block: block(
      n,
      { ...row, text, page: null, pageLabel: null, seconds: null, sourceId: row.id },
      boundary,
    ),
    passage: {
      n,
      sourceId: row.id,
      sourceTitle: row.title || UNTITLED,
      page: null,
      pageLabel: null,
      passage,
    },
  };
}

// Blocks joined as they come, while they fit the budget.
class Assembly {
  readonly blocks: string[] = [];
  readonly passages: ChatCitation[] = [];
  private length = 0;

  constructor(private readonly budgetTokens: number) {}

  /** False, and nothing added, when the block would go over the budget. */
  add(next: string, passage: ChatCitation): boolean {
    const added = (this.blocks.length > 0 ? BLOCK_SEPARATOR.length : 0) + next.length;
    if (Math.ceil((this.length + added) / CHARS_PER_TOKEN) > this.budgetTokens) {
      return false;
    }
    this.blocks.push(next);
    this.passages.push(passage);
    this.length += added;
    return true;
  }

  get text(): string {
    return this.blocks.join(BLOCK_SEPARATOR);
  }
}

async function assemble(
  tx: Tx,
  options: { notebookId: string; budgetTokens: number; boundary: string },
  empty: StudioContext,
): Promise<StudioContext> {
  const { notebookId, budgetTokens, boundary } = options;
  const { chunk, source } = schema;
  // In the order of the sources list (oldest first). The chunks' sizes come along, so
  // that a notebook far over the budget never has its chunks read.
  const sources: SourceRow[] = await tx
    .select({
      id: source.id,
      title: source.title,
      site: source.site,
      publishedDate: source.publishedDate,
      note: source.note,
      summary: source.summary,
      topics: source.topics,
      // Only needed without a summary.
      beginning: sql<string | null>`case when ${source.summary} is null
        then left(${source.markdown}, ${MAX_BEGINNING}) end`,
      // bigint: Bun.sql may give a string or a BigInt, Number() takes both.
      chunkCount: sql<number | string | bigint>`(
        select count(*) from ${chunk} where ${chunk.sourceId} = ${source.id}
      )`,
      chunkChars: sql<number | string | bigint>`(
        select coalesce(sum(char_length(${chunk.text})), 0)::bigint
        from ${chunk} where ${chunk.sourceId} = ${source.id}
      )`,
    })
    .from(source)
    .where(
      and(
        eq(source.notebookId, notebookId),
        eq(source.status, "ready"),
        eq(source.selected, true),
      ),
    )
    .orderBy(asc(source.createdAt), asc(source.id));
  if (sources.length === 0) return empty;
  const result = { boundary, sourceCount: sources.length };

  const chunks = await readChunks(tx, notebookId, sources, budgetTokens, boundary);
  if (chunks !== null) return { ...result, mode: "chunks", ...chunks, omitted: 0 };

  // One block per source, whole sources only, as many as fit.
  const assembly = new Assembly(budgetTokens);
  for (const row of sources) {
    const { block: next, passage } = summaryBlock(
      assembly.passages.length + 1,
      row,
      boundary,
    );
    if (!assembly.add(next, passage)) break;
  }
  const omitted = sources.length - assembly.passages.length;
  let text = assembly.text;
  // Outside the budget: one short line, so the model knows the sources aren't complete.
  if (omitted > 0) {
    const more = assembly.passages.length > 0 ? "more " : "";
    const are = omitted === 1 ? "source is" : "sources are";
    const line = `(${omitted} ${more}${are} left out.)`;
    text = text === "" ? line : `${text}${BLOCK_SEPARATOR}${line}`;
  }
  return { ...result, mode: "summaries", text, passages: assembly.passages, omitted };
}

/**
 * Every chunk as a numbered block, in source order then position; a source without
 * chunks (none from ingestion has none, but a note might) as its summary block. Null when
 * that doesn't fit the budget: checked from the sizes first (the headers counted), then
 * block by block.
 */
async function readChunks(
  tx: Tx,
  notebookId: string,
  sources: SourceRow[],
  budgetTokens: number,
  boundary: string,
): Promise<{ text: string; passages: ChatCitation[] } | null> {
  const totalChunks = sources.reduce((total, row) => total + Number(row.chunkCount), 0);
  // The widest number any block gets: its digits are part of every header's length.
  const widest = totalChunks + sources.length;
  let estimate = 0;
  for (const row of sources) {
    const count = Number(row.chunkCount);
    if (count === 0) {
      estimate += summaryBlock(widest, row, boundary).block.length;
    } else {
      const header = block(
        widest,
        {
          ...row,
          sourceId: row.id,
          text: "",
          page: null,
          pageLabel: null,
          seconds: null,
        },
        boundary,
      ).length;
      estimate += Number(row.chunkChars) + count * (header + BLOCK_SEPARATOR.length);
    }
  }
  // The estimate gives every block the widest number, so it can be a little high: near the
  // budget, the exact count below decides.
  if (Math.ceil(estimate / CHARS_PER_TOKEN) > budgetTokens * 1.01) return null;

  const { chunk } = schema;
  const rows = await tx
    .select({
      sourceId: chunk.sourceId,
      text: chunk.text,
      page: chunk.page,
      pageLabel: chunk.pageLabel,
      endPage: chunk.endPage,
      endPageLabel: chunk.endPageLabel,
      seconds: chunk.startSeconds,
    })
    .from(chunk)
    .where(
      and(
        eq(chunk.notebookId, notebookId),
        inArray(
          chunk.sourceId,
          sources.map((row) => row.id),
        ),
      ),
    )
    .orderBy(asc(chunk.sourceId), asc(chunk.position));
  const bySource = Map.groupBy(rows, (row) => row.sourceId);

  const assembly = new Assembly(budgetTokens);
  for (const row of sources) {
    const own = bySource.get(row.id) ?? [];
    if (own.length === 0) {
      const { block: next, passage } = summaryBlock(
        assembly.passages.length + 1,
        row,
        boundary,
      );
      if (!assembly.add(next, passage)) return null;
      continue;
    }
    for (const piece of own) {
      const n = assembly.passages.length + 1;
      const next = block(n, { ...row, ...piece }, boundary);
      const passage: ChatCitation = {
        n,
        sourceId: row.id,
        sourceTitle: row.title || UNTITLED,
        page: piece.page,
        pageLabel: piece.pageLabel,
        seconds: piece.seconds,
        passage: piece.text,
      };
      // Across a page break: cited as "pp. 21–22", as in the chat (exploration F5).
      if (piece.page !== null && piece.endPage !== null && piece.endPage > piece.page) {
        passage.endPage = piece.endPage;
        passage.endPageLabel = piece.endPageLabel;
      }
      if (!assembly.add(next, passage)) return null;
    }
  }
  return { text: assembly.text, passages: assembly.passages };
}
