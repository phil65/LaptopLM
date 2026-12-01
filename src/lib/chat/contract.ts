import "server-only";

import { z } from "zod";

// What the model sees of a `search_sources` result, fixed in one place: the chat route
// (toModelOutput) writes it, the mock model (src/lib/ai/mock.ts) reads it. A text block
// whose first line is JSON with the passage numbers of this result, then the passages,
// each already delimited by the route (header and text inside its random boundary).
//
//   {"passages":[1,2]}
//
//   <passage-…>[1] Title · site · date · note
//   …</passage-…>

export const SEARCH_SOURCES_TOOL = "search_sources";

// A search query's cap (task 2.1): the mock's query, the user's question, is cut to it.
export const MAX_SEARCH_QUERY_LENGTH = 300;

export type ModelPassage = { n: number; block: string };

export function formatPassagesForModel(passages: readonly ModelPassage[]): string {
  const head = JSON.stringify({ passages: passages.map((passage) => passage.n) });
  return [head, ...passages.map((passage) => passage.block)].join("\n\n");
}

const head = z.strictObject({ passages: z.array(z.int().positive()) });

/** The passage numbers of a result in that shape; null when it isn't one. */
export function parsePassageNumbers(text: string): number[] | null {
  const firstLine = text.split("\n", 1)[0] ?? "";
  let json: unknown;
  try {
    json = JSON.parse(firstLine);
  } catch {
    return null;
  }
  const parsed = head.safeParse(json);
  return parsed.success ? parsed.data.passages : null;
}
