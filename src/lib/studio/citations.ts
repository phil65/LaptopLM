import "server-only";

import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { resolveCitations, type ResolvedCitations } from "@/lib/chat/citations";
import type { ChatCitation } from "@/lib/db/schema";

// A studio text's [n] markers, resolved against the passages of its context
// (./context.ts): the chat's rules, so studio texts cite the way answers do.
//
// The marker rules are the chat's own `resolveCitations` (src/lib/chat/citations.ts).
// TODO: task 2.4 replaces its body with one that also skips code and removes reference
// definitions; then `withoutDefinitions` here is redundant (it stays harmless) and can go.

// Removing a definition or a marker can join text into a new definition (`[x[99]]: url`
// is none until the invented [99] goes); a few passes see that. Text still holding one
// after them is hostile: every `]:` is escaped then, which no definition survives.
const MAX_PASSES = 3;

/**
 * Markdown without reference definitions (`[1]: https://…`), so that no `[n]` marker or
 * other bracket can become a link to a target the model wrote. Parsed as the renderer
 * parses it (CommonMark with GFM): a `[1]: …` inside code or a paragraph stays text.
 */
export function withoutDefinitions(markdown: string): string {
  // A definition's label is followed by its colon directly.
  if (!markdown.includes("]:")) return markdown;
  const root = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  const ranges: { start: number; end: number }[] = [];
  const stack: Nodes[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "definition") {
      const start = node.position?.start.offset;
      let end = node.position?.end.offset;
      if (start === undefined || end === undefined) continue;
      // The line break after a definition that had its line to itself goes with it.
      const ownLine = start === 0 || markdown[start - 1] === "\n";
      if (ownLine && markdown[end] === "\n") end += 1;
      ranges.push({ start, end });
      continue;
    }
    if ("children" in node) stack.push(...(node.children as Nodes[]));
  }
  if (ranges.length === 0) return markdown;
  ranges.sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let at = 0;
  for (const range of ranges) {
    parts.push(markdown.slice(at, range.start));
    at = range.end;
  }
  parts.push(markdown.slice(at));
  return parts.join("");
}

/**
 * A studio text with only the markers of its context's passages left (`[7]` the context
 * doesn't have goes, `[2, 9]` becomes `[2]`), without reference definitions, and the
 * passages the remaining markers cite, in order of their numbers.
 */
export function resolveStudioCitations(
  text: string,
  passages: readonly ChatCitation[],
): ResolvedCitations {
  const byNumber = new Map(passages.map((passage) => [passage.n, passage]));
  let current = text;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const stripped = withoutDefinitions(current);
    const resolved = resolveCitations(stripped, byNumber);
    if (resolved.text === stripped && withoutDefinitions(stripped) === stripped) {
      return resolved;
    }
    current = resolved.text;
  }
  // Still changing: hostile nesting. No `]:` is left to start a definition.
  return resolveCitations(withoutDefinitions(current).replaceAll("]:", "]\\:"), byNumber);
}
