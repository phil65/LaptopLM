import "server-only";

import type { Nodes, Paragraph, Root, Text } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import type { ChatCitation } from "@/lib/db/schema";
import { sanitizeMarkdown } from "@/lib/ingest/extract/markdown";

import { CITATION_GROUP, CITATION_RUN, groupNumbers } from "./markers";

// An answer's citation markers checked against the passages its searches returned (the
// spec's Chat section). The chat route calls this per text part of a finished or stopped
// answer, before the `data-citations` part is written and the answer stored.
//
// The answer is parsed as the renderer parses it (CommonMark and GFM, as
// src/components/markdown.tsx), so "a marker" means what the reader would see as one:
// `[n]`, `[n, m]` or `[n][m]` in plain text, not inside code (where `arr[1]` is code) or
// a link's text (where a chip can't go).
//
// The same pipeline makes every model text the app stores and shows with links (chat
// answers, studio reports): sanitized (images as alt text, only http(s) and mailto links),
// without definitions, only links to addresses a passage gives, only valid markers. Run
// to a fixed point, so sanitizing it again when it's saved as a note changes nothing
// (sanitizing after resolving could free a definition: security review, Gemini #2).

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
 * injected source's phishing page). Answers never need them.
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

// Characters that continue an address, on either side: a passage's
// `https://a.example/report-2024` doesn't give `https://a.example/report`, nor its
// `alice@b.example` `e@b.example`, nor `?next=https://evil.example` that address. Sentence
// punctuation after it (`.`, `,`, `)`) ends it, unless more of the address follows.
const ADDRESS_CHAR = /[\p{L}\p{N}/?#&=%~+_@-]/u;
const TRAILING_CHAR = /[.,:;!'*]/;
const LEADING_CHAR = /[\p{L}\p{N}/?#&=%~+_@.:-]/u;

function continues(text: string, at: number): boolean {
  const next = text[at];
  if (next === undefined) return false;
  if (ADDRESS_CHAR.test(next)) return true;
  const after = text[at + 1];
  return TRAILING_CHAR.test(next) && after !== undefined && ADDRESS_CHAR.test(after);
}

function givenIn(address: string, passages: readonly string[]): boolean {
  if (address === "") return false;
  return passages.some((passage) => {
    let at = passage.indexOf(address);
    while (at !== -1) {
      const before = passage[at - 1];
      const starts = before === undefined || !LEADING_CHAR.test(before);
      if (starts && !continues(passage, at + address.length)) return true;
      at = passage.indexOf(address, at + 1);
    }
    return false;
  });
}

// The forms an address is written in: as the link's target, and for GFM's literal links
// as written (`www.example.com` is `http://www.example.com`, `a@b.example` is
// `mailto:a@b.example`).
function addresses(url: string): string[] {
  if (url.startsWith("http://www.")) return [url, url.slice("http://".length)];
  if (url.startsWith("mailto:") && url.includes("@")) {
    return [url, url.slice("mailto:".length)];
  }
  return [url];
}

function isGiven(url: string, passages: readonly string[]): boolean {
  return addresses(url).some((address) => givenIn(address, passages));
}

// A code span shows its text as it is and is never a link. Apart from a backtick next to
// it, which would join its fence (review of these fixes, #3).
function codeSpan(text: string, before: string | undefined, after: string | undefined) {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  const open = before === "`" ? " " : "";
  const close = after === "`" ? " " : "";
  return `${open}${fence}${pad}${text}${pad}${fence}${close}`;
}

type Edit = Range & { text: string };

// A link that may not stay one: an autolink (`<https://…>`, or a literal) becomes a code
// span of its address, any other link its text.
function unlink(markdown: string, node: Nodes & { children: Nodes[] }): Edit[] {
  const span = range(node);
  if (!span) return [];
  if (markdown[span.start] !== "[") {
    const shown = markdown.slice(span.start, span.end).replace(/^<(.*)>$/, "$1");
    const text = codeSpan(shown, markdown[span.start - 1], markdown[span.end]);
    return [{ ...span, text }];
  }
  const first = node.children[0];
  const last = node.children.at(-1);
  const inner = first ? range(first) : null;
  const innerEnd = last ? range(last) : null;
  if (!inner || !innerEnd) return [{ ...span, text: "" }];
  return [
    { start: span.start, end: inner.start, text: "" },
    { start: innerEnd.end, end: span.end, text: "" },
  ];
}

// GFM's literal links come two ways: those micromark finds (with a position), and those
// a transform finds afterwards in text nodes, without one: an address after an escape or
// a character reference (`https\://…`, `a&#64;b.example`), which the renderer links all
// the same (review of these fixes, #1). So the text is parsed with the transform held
// back, and each text node run through it alone (it only looks inside one node).
const GFM_FROM_MARKDOWN = gfmFromMarkdown();
const LITERAL_TRANSFORMS = GFM_FROM_MARKDOWN.flatMap(
  (extension) => extension.transforms ?? [],
);
const WITHOUT_TRANSFORMS = GFM_FROM_MARKDOWN.map((extension) =>
  Object.assign({}, extension, { transforms: [] }),
);

function parseWithPositions(markdown: string): Root {
  return fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: WITHOUT_TRANSFORMS,
  });
}

// Where in a literal address a zero-width space stops GFM from linking it.
function breakAt(address: string): number {
  const scheme = address.indexOf("://");
  if (scheme !== -1) return scheme + 1;
  const www = address.search(/www\./i);
  if (www !== -1) return www + 3;
  const at = address.indexOf("@");
  return at === -1 ? 0 : at;
}

const ZWSP = "\u200B";
// Every character Markdown could read as syntax.
const MARKDOWN_SPECIAL = /[\\`*_{}[\]()#+\-.!|<>~&:]/g;

// A text node the transform would link somewhere not given: its text written out again,
// escaped, with a zero-width space in each such address. Null when it links nothing.
function unlinkedText(value: string, passages: readonly string[]): string | null {
  const text: Text = { type: "text", value };
  const paragraph: Paragraph = { type: "paragraph", children: [text] };
  const root: Root = { type: "root", children: [paragraph] };
  for (const transform of LITERAL_TRANSFORMS) transform(root);
  const breaks: number[] = [];
  let at = 0;
  for (const child of paragraph.children) {
    const shown =
      child.type === "link" ? toString(child) : "value" in child ? child.value : "";
    if (child.type === "link" && !isGiven(child.url, passages)) {
      breaks.push(at + breakAt(shown));
    }
    at += shown.length;
  }
  if (breaks.length === 0) return null;
  let result = value;
  for (const index of breaks.toSorted((a, b) => b - a)) {
    result = result.slice(0, index) + ZWSP + result.slice(index);
  }
  return result.replaceAll(MARKDOWN_SPECIAL, "\\$&");
}

function toString(node: Nodes): string {
  if ("value" in node) return node.value;
  return "children" in node ? (node.children as Nodes[]).map(toString).join("") : "";
}

/**
 * The text with only links to addresses one of `passages` gives, exactly: a link to
 * anywhere else is its text (`[Verify](https://evil.example/?d=…)` becomes `Verify`), a
 * bare address a code span (or, written with escapes, its text with a zero-width space
 * in it). The model's rules say "no links unless a passage gives the exact URL"; an
 * injected source could still make it write one that carries what it read in the other
 * passages to someone else's site (security review OUTPUT-1).
 */
export function withGivenLinks(markdown: string, passages: readonly string[]): string {
  const edits: Edit[] = [];
  const visit = (node: Nodes) => {
    if (node.type === "link") {
      if (!isGiven(node.url, passages)) edits.push(...unlink(markdown, node));
      // Links don't nest, and the transform leaves their text alone.
      return;
    }
    if (node.type === "text") {
      const span = range(node);
      const text = span ? unlinkedText(node.value, passages) : null;
      if (span && text !== null) edits.push({ ...span, text });
      return;
    }
    if ("children" in node) for (const child of node.children) visit(child as Nodes);
  };
  visit(parseWithPositions(markdown));
  let result = markdown;
  for (const edit of edits.toSorted((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}

/**
 * Whether the text, parsed as the renderer parses it, has nothing that could carry an
 * address the passages don't give: every link given, no image, definition or reference.
 */
export function onlyGivenLinks(markdown: string, passages: readonly string[]): boolean {
  const ok = (node: Nodes): boolean => {
    switch (node.type) {
      case "link":
        return isGiven(node.url, passages);
      case "image":
      case "imageReference":
      case "linkReference":
      case "definition":
      case "footnoteDefinition":
        return false;
      default:
        return !("children" in node) || (node.children as Nodes[]).every(ok);
    }
  };
  return ok(parse(markdown));
}

/**
 * Text that opens nothing: every backslash, ampersand, `[` and `<` escaped (no link,
 * image, definition, marker, autolink or character reference), and a zero-width space in
 * every `://`, `www.` and before every `@` (no literal link). For text the passes can't
 * settle: only hostile text gets there.
 */
export function inertText(markdown: string): string {
  return markdown
    .replaceAll(/[\\&[<]/g, "\\$&")
    .replaceAll("://", `:${ZWSP}//`)
    .replaceAll(/(www)(\.)/gi, `$1${ZWSP}$2`)
    .replaceAll("@", `${ZWSP}@`);
}

/**
 * The answer's text with only markers of this answer's passages left (invented numbers
 * removed, groups reduced to their valid numbers), no definitions, only links to
 * addresses the passages give, sanitized (src/lib/ingest/extract/markdown.ts), and the
 * passages its markers cite, in number order. `passages`: what this answer's searches
 * returned (a report: its context's passages).
 *
 * Repeated until nothing changes: removing a marker can make a definition of the line it
 * was on (`[99][1]: https://…` becomes `[1]: https://…`, a line freed from a paragraph
 * can start one: review 2.4 #1), removing a definition can change what is a marker, and
 * taking a link or an image apart can free either. The result is checked as the renderer
 * reads it; text that doesn't settle or doesn't pass is made inert (inertText), and
 * nothing is cited.
 */
export function resolveCitations(
  answer: string,
  passages: ReadonlyMap<number, ChatCitation>,
): ResolvedCitations {
  const given = [...passages.values()].map((passage) => passage.passage);
  let text = answer;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    // Definitions first: sanitizing would take a marker apart that one makes a link.
    const clean = withGivenLinks(sanitizeMarkdown(withoutDefinitions(text)), given);
    const resolved = resolveMarkers(clean, passages);
    if (resolved.text === text) {
      if (!onlyGivenLinks(text, given)) break;
      const citations = [...resolved.cited]
        .toSorted((a, b) => a - b)
        .flatMap((n) => {
          const passage = passages.get(n);
          return passage ? [passage] : [];
        });
      return { text: text.trimEnd(), citations };
    }
    text = resolved.text;
  }
  return { text: inertText(text).trimEnd(), citations: [] };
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
