import "server-only";

import type { ChatCitation } from "@/lib/db/schema";

// THE SEAM FOR TASK 2.4. The chat route calls resolveCitations once per text part of a
// finished (or stopped) answer, after the model is done and before the `data-citations`
// part is written and the answer stored (src/lib/chat/answer.ts, `finishAnswer`).
//
// For now a placeholder, so the flow works end to end: a marker `[n]` or `[n, m]` keeps
// the numbers of passages this answer's searches returned and loses the others; the
// citations are the kept numbers' passages. Task 2.4 replaces the body: markers outside
// code only, `[1][2]`, and every Markdown reference definition removed (so a marker can
// never become a link).

export type ResolvedCitations = { text: string; citations: ChatCitation[] };

const MARKER = /\[(\d+(?:\s*,\s*\d+)*)\]/g;

/**
 * The answer's text with only valid markers left, and the passages they cite (in order
 * of their numbers). `passages`: what this answer's searches returned, by number.
 */
export function resolveCitations(
  text: string,
  passages: ReadonlyMap<number, ChatCitation>,
): ResolvedCitations {
  const cited = new Set<number>();
  const resolved = text.replaceAll(MARKER, (_marker, list: string) => {
    const kept = list
      .split(",")
      .map((value) => Number(value.trim()))
      .filter((n) => passages.has(n));
    for (const n of kept) cited.add(n);
    return kept.length === 0 ? "" : `[${kept.join(", ")}]`;
  });
  const citations = [...cited]
    .toSorted((a, b) => a - b)
    .flatMap((n) => {
      const passage = passages.get(n);
      return passage ? [passage] : [];
    });
  return { text: resolved, citations };
}
