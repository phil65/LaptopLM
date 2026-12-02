import "server-only";

import { resolveCitations, type ResolvedCitations } from "@/lib/chat/citations";
import type { ChatCitation } from "@/lib/db/schema";

// A studio text's [n] markers, resolved against the passages of its context
// (./context.ts) by the chat's own rules (src/lib/chat/citations.ts), so studio texts
// cite the way answers do: markers outside code and links, only the context's numbers,
// no reference or footnote definition left (none can be made by removing a marker
// either), nested markers however deep.

/**
 * A studio text with only the markers of its context's passages left (`[7]` the context
 * doesn't have goes, `[2, 9]` becomes `[2]`), without definitions, and the passages the
 * remaining markers cite, in order of their numbers.
 */
export function resolveStudioCitations(
  text: string,
  passages: readonly ChatCitation[],
): ResolvedCitations {
  return resolveCitations(text, new Map(passages.map((passage) => [passage.n, passage])));
}
