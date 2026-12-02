import "server-only";

import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import type { ChatCitation } from "@/lib/db/schema";

// An answer's citation markers checked against the passages its searches returned (the
// spec's Chat section). The chat route calls this per text part of a finished or stopped
// answer, before the `data-citations` part is written and the answer stored.
//
// The answer is parsed as the renderer parses it (CommonMark and GFM, as
// src/components/markdown.tsx), so "a marker" means what the reader would see as one:
// `[n]`, `[n, m]` or `[n][m]` in plain text, not inside code (where `arr[1]` is code) or
// a link's text (where a chip can't go).

export type ResolvedCitations = { text: string; citations: ChatCitation[] };

// A marker, with the spaces before it (removed with an invalid one).
const MARKER = /([ \t]*)\[(\d+(?:[ \t]*,[ \t]*\d+)*)\]/g;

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
  // Not reachable with real input; still, an answer that keeps producing definitions is
  // no answer to show.
  return "";
}

/**
 * The answer's text with only markers of this answer's passages left (invented numbers
 * removed, groups reduced to their valid numbers), no definitions, and the passages its
 * markers cite, in number order. `passages`: what this answer's searches returned.
 */
export function resolveCitations(
  answer: string,
  passages: ReadonlyMap<number, ChatCitation>,
): ResolvedCitations {
  const text = withoutDefinitions(answer);
  // Plain text the reader sees: text nodes outside code (code nodes have no text
  // children; inline code is a leaf) and outside links.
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
    result += text
      .slice(start, end)
      .replaceAll(MARKER, (_marker, space: string, list: string) => {
        const kept = list
          .split(",")
          .map((value) => Number(value.trim()))
          .filter((n) => passages.has(n));
        for (const n of kept) cited.add(n);
        return kept.length === 0 ? "" : `${space}[${[...new Set(kept)].join(", ")}]`;
      });
    done = end;
  }
  result += text.slice(done);
  const citations = [...cited]
    .toSorted((a, b) => a - b)
    .flatMap((n) => {
      const passage = passages.get(n);
      return passage ? [passage] : [];
    });
  return { text: result.trimEnd(), citations };
}
