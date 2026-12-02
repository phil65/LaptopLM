import "server-only";

import { tool } from "ai";
import { z } from "zod";

import type { ChatCitation } from "@/lib/db/schema";
import { withoutBoundary } from "@/lib/ingest/summarize";
import { searchChunks, type SearchHit, type SearchOptions } from "@/lib/search";
import { findLimitError, type LimitError } from "@/lib/usage/errors";

import { formatPassagesForModel, SEARCH_SOURCES_TOOL } from "./contract";

// The chat's one tool. Its result has two shapes: `execute` returns display data for the
// browser (numbers, titles, pages: no passage text, which the browser only gets for the
// passages an answer cites), `toModelOutput` the passages for the model, delimited by the
// request's random boundary (the contract in ./contract.ts).

// Searches per answer: the model may call the tool several times in one step, and each
// search is an embedding call and two scans.
export const MAX_SEARCHES = 6;
export const PASSAGES_PER_SEARCH = 8;

export type DisplayPassage = Pick<
  ChatCitation,
  | "n"
  | "sourceId"
  | "sourceTitle"
  | "page"
  | "pageLabel"
  | "endPage"
  | "endPageLabel"
  | "seconds"
>;

// A passage across a page break names its last page too; one of one page stays as it was
// (no keys: stored citations of one page don't change).
// A recording's passage names its time the same way (task 8.2, 8.3).
function withPageEnd<
  T extends Pick<ChatCitation, "endPage" | "endPageLabel" | "seconds">,
>(passage: T, hit: Pick<SearchHit, "endPage" | "endPageLabel" | "seconds">): T {
  if (hit.endPage !== null) {
    passage.endPage = hit.endPage;
    passage.endPageLabel = hit.endPageLabel;
  }
  if (hit.seconds !== null) passage.seconds = hit.seconds;
  return passage;
}

// ok: searched (maybe without hits); failed: the search itself failed (an embedding
// outage); limit: not searched, the answer has used its searches.
// `count`: the passages found; a stored answer keeps only that (its passages' text is in
// its citations), so a search step reloaded from the database is `{ status: "ok", count,
// passages: [] }`.
export type SearchDisplay = {
  status: "ok" | "failed" | "limit";
  count: number;
  passages: DisplayPassage[];
};

const NOTES: Record<Exclude<SearchDisplay["status"], "ok">, string> = {
  failed:
    "The search failed. Answer from the passages you already have, or say that the sources couldn't be searched.",
  limit:
    "The search limit for this answer is reached. Answer from the passages you already have.",
};

export const SEARCH_DESCRIPTION = [
  "Search the notebook's selected sources. Returns numbered passages to answer from and",
  "cite. Use a few keywords (names, numbers, key terms), not a whole question; all words",
  'must match for keyword hits, `or` and "exact phrases" work as on the web. Search again',
  "with other words when the passages don't cover the question.",
].join(" ");

const UNTITLED = "Untitled source";

// One line, nothing that could close the passage's block.
function headerField(value: string, boundary: string): string {
  return withoutBoundary(value, boundary).replaceAll(/\s+/g, " ").trim();
}

/** A passage as the model reads it: header and text inside the boundary. */
export function passageBlock(n: number, hit: SearchHit, boundary: string): string {
  const header = [hit.title || UNTITLED, hit.site, hit.publishedDate, hit.note]
    .map((value) => (value ? headerField(value, boundary) : ""))
    .filter((value) => value !== "")
    .join(" · ");
  return [
    `<passage-${boundary}>[${n}] ${header}`,
    withoutBoundary(hit.text, boundary),
    `</passage-${boundary}>`,
  ].join("\n");
}

export type Search = (options: SearchOptions) => Promise<SearchHit[]>;

export type SearchSessionOptions = {
  notebookId: string;
  // The ticked, ready sources, read when the request came in.
  sourceIds: readonly string[];
  boundary: string;
  search?: Search;
  // The budget refused the search's embedding (src/lib/usage): the answer ends with its
  // message instead of the model answering around a "failed" search (review 6.1 #10).
  onRefused?: (error: LimitError) => void;
};

/**
 * The tool for one answer, with the answer's passages: numbered across all its searches
 * (a passage found again keeps its number), so the answer's markers name one passage
 * each.
 */
export function createSearchSession(options: SearchSessionOptions) {
  const { notebookId, sourceIds, boundary, search = searchChunks } = options;
  const numbers = new Map<string, number>();
  const passages = new Map<number, ChatCitation>();
  const blocks = new Map<number, string>();
  let searches = 0;

  const searchSources = tool({
    description: SEARCH_DESCRIPTION,
    inputSchema: z.object({
      query: z.string().describe("A few keywords to search the sources for"),
    }),
    execute: async ({ query }, { abortSignal }): Promise<SearchDisplay> => {
      searches += 1;
      if (searches > MAX_SEARCHES) return { status: "limit", count: 0, passages: [] };
      let hits: SearchHit[];
      try {
        hits = await search({
          notebookId,
          sourceIds,
          query,
          limit: PASSAGES_PER_SEARCH,
          abortSignal,
        });
      } catch (error) {
        // An abort ends the answer anyway; anything else (an embedding outage) is a
        // failed search the model can answer around, not a crashed answer.
        if (abortSignal?.aborted) throw error;
        const limit = findLimitError(error);
        if (limit && options.onRefused) {
          options.onRefused(limit);
          throw limit;
        }
        console.warn("A chat search failed", error);
        return { status: "failed", count: 0, passages: [] };
      }
      const display = hits.map((hit): DisplayPassage => {
        let n = numbers.get(hit.chunkId);
        if (n === undefined) {
          n = numbers.size + 1;
          numbers.set(hit.chunkId, n);
          passages.set(
            n,
            withPageEnd<ChatCitation>(
              {
                n,
                sourceId: hit.sourceId,
                sourceTitle: hit.title || UNTITLED,
                page: hit.page,
                pageLabel: hit.pageLabel,
                passage: hit.text,
              },
              hit,
            ),
          );
          blocks.set(n, passageBlock(n, hit, boundary));
        }
        return withPageEnd<DisplayPassage>(
          {
            n,
            sourceId: hit.sourceId,
            sourceTitle: hit.title || UNTITLED,
            page: hit.page,
            pageLabel: hit.pageLabel,
          },
          hit,
        );
      });
      return { status: "ok", count: display.length, passages: display };
    },
    toModelOutput: ({ output }) => {
      const text = formatPassagesForModel(
        output.passages.flatMap(({ n }) => {
          const block = blocks.get(n);
          return block === undefined ? [] : [{ n, block }];
        }),
      );
      return {
        type: "text",
        value: output.status === "ok" ? text : `${text}\n\n${NOTES[output.status]}`,
      };
    },
  });

  return {
    tools: { [SEARCH_SOURCES_TOOL]: searchSources },
    // What the answer's markers can cite, by number.
    passages: passages as ReadonlyMap<number, ChatCitation>,
    searchCount: () => searches,
  };
}
