import "server-only";

import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import type { ChatCitation } from "@/lib/db/schema";

import { CITATION_GROUP, CITATION_RUN, groupNumbers } from "./markers";

// An answer's citation markers checked against the passages its searches returned (the
// spec's Chat section). The chat route calls this per text part of a finished or stopped
// answer, before the `data-citations` part is written and the answer stored.
//
// The answer is parsed as the renderer parses it (CommonMark and GFM, as
// src/components/markdown.tsx), so "a marker" means what the reader would see as one:
// `[n]`, `[n, m]` or `[n][m]` in plain text, not inside code (where `arr[1]` is code) or
// a link's text (where a chip can't go).

export type ResolvedCitations = { text: string; citations: ChatCitation[] };

// Markers come in runs (CITATION_RUN, ./markers.ts, which the chat's answer renderer
// matches too): an invalid one goes, and the run's space with it only if nothing of the
// run is left (review 2.4 #5).
export { CITATION_RUN };

// The `[` at `index` escaped (`\[`): an odd number of backslashes right before it.
function escaped(source: string, index: number): boolean {
  let count = 0;
  for (let at = index - 1; at >= 0 && source[at] === "\\"; at--) count += 1;
  return count % 2 === 1;
}

function parse(markdown: string) {
  return fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
}

type Range = { start: number; end: number };

function range(node: Nodes): Range | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? null : { start, end };
}

function collect(
  node: Nodes,
  keep: (node: Nodes) => "take" | "skip" | "descend",
): Range[] {
  const verdict = keep(node);
  if (verdict === "take") {
    const span = range(node);
    return span ? [span] : [];
  }
  if (verdict === "skip" || !("children" in node)) return [];
  return node.children.flatMap((child) => collect(child as Nodes, keep));
}

function cut(text: string, ranges: Range[]): string {
  let result = text;
  for (const { start, end } of ranges.toSorted((a, b) => b.start - a.start)) {
    result = result.slice(0, start) + result.slice(end);
  }
  return result;
}

// Removing a definition changes the lines around it; parsing again until none is left
// leaves no way to bring one back. Each pass removes at least one, so this ends.
const MAX_PASSES = 20;

/**
 * The answer without any link reference or footnote definition (`[1]: https://…`): with
 * one, the renderer would turn the marker `[1]` into a link to wherever it points (an
 * injected source's phishing page). Answers never need them; inline links stay.
 */
export function withoutDefinitions(markdown: string): string {
  let text = markdown;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const definitions = collect(parse(text), (node) =>
      node.type === "definition" || node.type === "footnoteDefinition"
        ? "take"
        : "descend",
    );
    if (definitions.length === 0) return text;
    text = cut(text, definitions);
  }
  // Only hostile text gets here: every `]:` escaped, no definition survives that.
  return text.replaceAll("]:", "]\\:");
}

/**
 * The answer's text with only markers of this answer's passages left (invented numbers
 * removed, groups reduced to their valid numbers), no definitions, and the passages its
 * markers cite, in number order. `passages`: what this answer's searches returned.
 *
 * Repeated until nothing changes: removing a marker can make a definition of the line it
 * was on (`[99][1]: https://…` becomes `[1]: https://…`, a line freed from a paragraph
 * can start one: review 2.4 #1), and removing a definition can change what is a marker.
 */
export function resolveCitations(
  answer: string,
  passages: ReadonlyMap<number, ChatCitation>,
): ResolvedCitations {
  let text = answer;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const clean = withoutDefinitions(text);
    const resolved = resolveMarkers(clean, passages);
    if (resolved.text === clean) {
      const citations = [...resolved.cited]
        .toSorted((a, b) => a - b)
        .flatMap((n) => {
          const passage = passages.get(n);
          return passage ? [passage] : [];
        });
      return { text: clean.trimEnd(), citations };
    }
    text = resolved.text;
  }
  // Only hostile text gets here (markers nested deeper than the passes, each removing one
  // layer): every `[` becomes a character reference, which renders as `[` and opens no
  // link, definition or marker; nothing is cited.
  return { text: text.replaceAll("[", "&#91;").trimEnd(), citations: [] };
}

// One pass over the plain text the reader sees: text nodes outside code (code nodes have
// no text children; inline code is a leaf) and outside links. Matched in the Markdown
// source, where an escaped `\[` isn't a marker's start (removing what follows it would
// leave the backslash escaping something else: review 2.4 #2).
function resolveMarkers(
  text: string,
  passages: ReadonlyMap<number, ChatCitation>,
): { text: string; cited: Set<number> } {
  const spans = collect(parse(text), (node) => {
    if (node.type === "text") return "take";
    if (node.type === "link" || node.type === "linkReference") return "skip";
    return "descend";
  });
  const cited = new Set<number>();
  let result = "";
  let done = 0;
  for (const { start, end } of spans) {
    result += text.slice(done, start);
    const source = text.slice(start, end);
    result += source.replaceAll(
      CITATION_RUN,
      (run: string, space: string, groups: string, offset: number) => {
        const all = [...groups.matchAll(CITATION_GROUP)];
        // An escaped first group is text (`\[1]`), and the run's space stays with it; the
        // groups after it are markers all the same (M2 milestone review).
        const literal = escaped(source, offset + space.length) ? all.shift() : undefined;
        const kept = all.flatMap((group) => {
          const numbers = groupNumbers(group[1] ?? "").filter((n) => passages.has(n));
          for (const n of numbers) cited.add(n);
          return numbers.length === 0 ? [] : [`[${[...new Set(numbers)].join(", ")}]`];
        });
        if (literal) return `${space}${literal[0]}${kept.join("")}`;
        return kept.length === 0 ? "" : `${space}${kept.join("")}`;
      },
    );
    done = end;
  }
  result += text.slice(done);
  return { text: result, cited };
}
