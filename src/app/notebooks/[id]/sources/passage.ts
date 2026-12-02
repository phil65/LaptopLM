import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import { BREAK_TAG, safeImageSrc } from "@/components/markdown";
import { formatTimestamp } from "@/lib/timestamps";

// A cited passage in its source's view (the spec's Chat section): the citation carries the
// chunk's raw Markdown, the view shows the source rendered, so the passage is turned into
// the text the renderer shows and found in the view's text nodes. Markdown offsets don't
// map to rendered positions, and the text survives re-indexing; a source that changed
// just doesn't contain it any more.

/**
 * The text <Markdown> shows for this Markdown: parsed as it parses it (CommonMark and
 * GFM), without syntax (`#`, `**`, list markers, link targets), raw HTML as its text,
 * blocks on their own lines, whitespace inside them collapsed.
 */
export function passageText(markdown: string): string {
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  return textOf(tree)
    .split("\n")
    .map((line) => line.replaceAll(/[^\S\n]+/g, " ").trim())
    .filter((line) => line !== "")
    .join("\n");
}

// A footnote call whose definition isn't in the passage stays literal text there; in the
// view, where the definition is, it's a link the matching skips (`footnoteRegion`).
const FOOTNOTE_CALL = /\[\^[^\]\s]+\]/g;

// Blocks: their children on separate lines (a table's cells on one, apart).
const BLOCKS = new Set(["root", "blockquote", "list", "listItem", "table"]);

function textOf(node: Nodes): string {
  switch (node.type) {
    case "text":
      return node.value.replaceAll(FOOTNOTE_CALL, "").replaceAll(/\s+/g, " ");
    case "inlineCode":
      return node.value.replaceAll(/\s+/g, " ");
    case "code":
      return node.value;
    case "break":
      return "\n";
    // The renderer shows raw HTML as its text, a line break tag as a break
    // (src/components/markdown.tsx, remarkHtmlAsText).
    case "html":
      return BREAK_TAG.test(node.value.trim())
        ? "\n"
        : node.value.replaceAll(/\s+/g, " ");
    // Definitions render nothing; footnotes render at the end of the whole text, where
    // the matching doesn't look (`footnoteRegion`).
    case "definition":
    case "footnoteDefinition":
    case "footnoteReference":
    case "thematicBreak":
      return "";
    // An image the renderer may show has no text; a refused one shows its alt text.
    case "image":
      return safeImageSrc(node.url) ? "" : (node.alt ?? "");
    case "imageReference":
      return node.alt ?? "";
    case "tableRow":
      return node.children.map(textOf).join(" ");
    default:
      if (!("children" in node)) return "";
      return node.children.map(textOf).join(BLOCKS.has(node.type) ? "\n" : "");
  }
}

// What's compared: letters, digits and combining marks. Whatever else the passage and the
// view disagree on (whitespace between blocks and table cells, punctuation, leftover
// syntax of a passage cut out of a table or code block) doesn't count; a run of letters
// a sentence long doesn't turn up by chance.
const KEY_CHAR = /[\p{L}\p{N}\p{M}]/u;

type Position = { segment: number; offset: number };

// The key of texts in a row (a view's text nodes), with where each of its UTF-16 units
// came from.
function keyOf(segments: readonly string[]): {
  key: string;
  segment: Int32Array;
  offset: Int32Array;
} {
  const total = segments.reduce((sum, text) => sum + text.length, 0);
  const segment = new Int32Array(total);
  const offset = new Int32Array(total);
  let key = "";
  let length = 0;
  segments.forEach((text, index) => {
    let at = 0;
    for (const char of text) {
      if (KEY_CHAR.test(char)) {
        key += char;
        for (let unit = 0; unit < char.length; unit++) {
          segment[length] = index;
          offset[length] = at + unit;
          length++;
        }
      }
      at += char.length;
    }
  });
  return { key, segment, offset };
}

const plainKey = (text: string) => keyOf([text]).key;

// A prefix shorter than this could be found anywhere ("The results"): about six words.
const MIN_PREFIX = 30;
// The first sentence is a unit on its own, so it may be shorter, not a word or two.
const MIN_SENTENCE = 12;

// The end of a sentence, as the chunker splits them (src/lib/ingest/chunk.ts).
const SENTENCE_END = /[.!?…]["'”’)\]]*(?:\s|$)/;

/** The passage text's first sentence: up to its first full stop, or its first line. */
export function firstSentence(text: string): string {
  const line = text.split("\n", 1)[0] ?? "";
  const end = SENTENCE_END.exec(line);
  return end ? line.slice(0, end.index + end[0].length).trim() : line;
}

export type MatchKind = "exact" | "prefix" | "sentence";

export type PassageMatch = { kind: MatchKind; start: Position; end: Position };

// Where `needle` first occurs in `key`, as [start, end) in key units, or null.
function search(key: string, needle: string): [number, number] | null {
  if (needle === "") return null;
  const start = key.indexOf(needle);
  return start === -1 ? null : [start, start + needle.length];
}

// The longest prefix of `needle` found in `key` (at least `min` units). Whether a prefix
// is found only goes from yes to no as it grows: a binary search.
function longestPrefix(
  key: string,
  needle: string,
  min: number,
): [number, number] | null {
  if (needle.length < min) return null;
  let found = search(key, needle.slice(0, min));
  if (!found) return null;
  let low = min;
  let high = needle.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const at = search(key, needle.slice(0, middle));
    if (at) {
      found = at;
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  // Key units are UTF-16 code units: a prefix that ends on a high surrogate matched only
  // half of a character (𝑥 and 𝑦 share theirs), and its end would split the pair.
  const last = needle.charCodeAt(found[1] - found[0] - 1);
  if (last >= 0xd800 && last <= 0xdbff) return [found[0], found[1] - 1];
  return found;
}

/**
 * Finds a passage (raw Markdown) in rendered text given as segments (a view's text
 * nodes, in document order): the whole passage, else its longest prefix found, else its
 * first sentence. Start and end are positions in the segments; the end is exclusive.
 */
export function findPassage(
  segments: readonly string[],
  markdown: string,
): PassageMatch | null {
  const text = passageText(markdown);
  const needle = plainKey(text);
  const view = keyOf(segments);
  let kind: MatchKind = "exact";
  let found = search(view.key, needle);
  if (!found) {
    kind = "prefix";
    found = longestPrefix(view.key, needle, MIN_PREFIX);
  }
  if (!found) {
    kind = "sentence";
    const sentence = plainKey(firstSentence(text));
    found = sentence.length >= MIN_SENTENCE ? search(view.key, sentence) : null;
  }
  if (!found) return null;
  const [first, last] = [found[0], found[1] - 1];
  const start: Position = {
    segment: view.segment[first] as number,
    offset: view.offset[first] as number,
  };
  const end: Position = {
    segment: view.segment[last] as number,
    offset: (view.offset[last] as number) + 1,
  };
  // The key leaves out punctuation at the ends ("“", "12%."): taken in where the view has
  // the same characters right there, so the highlight ends with the sentence.
  const matched = kind === "sentence" ? firstSentence(text) : text;
  const lead = /^[^\p{L}\p{N}\p{M}\s]*/u.exec(matched)?.[0] ?? "";
  const trail =
    kind === "prefix" ? "" : (/[^\p{L}\p{N}\p{M}\s]*$/u.exec(matched)?.[0] ?? "");
  return {
    kind,
    start: extend(segments, start, lead, -1),
    end: extend(segments, end, trail, 1),
  };
}

// `position` moved over `chars` where the view has them next to it (forward from an end,
// backward from a start), across text nodes: a link's text and the full stop after it
// are two.
function extend(
  segments: readonly string[],
  position: Position,
  chars: string,
  direction: 1 | -1,
): Position {
  let { segment, offset } = position;
  let reached = position;
  const forward = direction === 1;
  for (const char of forward ? [...chars] : [...chars].toReversed()) {
    // Off the edge of this text node: on in the next (or previous) one.
    if (forward) {
      while (offset === (segments[segment]?.length ?? 0)) {
        if (segment + 1 >= segments.length) return reached;
        segment++;
        offset = 0;
      }
    } else {
      while (offset === 0) {
        if (segment === 0) return reached;
        segment--;
        offset = segments[segment]?.length ?? 0;
      }
    }
    const text = segments[segment] ?? "";
    const next = forward
      ? text.slice(offset, offset + char.length)
      : text.slice(offset - char.length, offset);
    if (next !== char) return reached;
    offset += forward ? char.length : -char.length;
    reached = { segment, offset };
  }
  return reached;
}

/**
 * How a citation names where it is: a recording's time ("12:34", task 8.2, 8.3), else
 * its page: "p. 17 (PDF p. 23)" with a printed label, else "PDF p. 23". A passage that
 * runs onto a later page (`more.endPage`) names both: "pp. 17–18 (PDF pp. 23–24)", "PDF
 * pp. 23–24" (exploration F5).
 */
export function pageDisplay(
  page: number | null | undefined,
  pageLabel: string | null | undefined,
  more?: {
    endPage?: number | null;
    endPageLabel?: string | null;
    seconds?: number | null;
  },
): string | null {
  if (more?.seconds != null) return formatTimestamp(more.seconds);
  const label = pageLabel?.trim() || null;
  if (page == null) return label ? `p. ${label}` : null;
  const endPage = more?.endPage;
  if (endPage == null || endPage <= page) {
    return label && label !== String(page)
      ? `p. ${label} (PDF p. ${page})`
      : `PDF p. ${page}`;
  }
  const endLabel = more?.endPageLabel?.trim() || null;
  const printed = label !== null && endLabel !== null;
  return printed && (label !== String(page) || endLabel !== String(endPage))
    ? `pp. ${label}–${endLabel} (PDF pp. ${page}–${endPage})`
    : `PDF pp. ${page}–${endPage}`;
}

// The view's text where a passage can be: not the footnote calls (their numbers count in
// order of use, the passage's don't) nor the footnotes at the end.
function footnoteRegion(element: Element): boolean {
  return (
    element.hasAttribute("data-footnote-ref") || element.hasAttribute("data-footnotes")
  );
}

/** The text nodes under `root` in document order, without footnotes. */
export function textNodes(root: Node): Text[] {
  const nodes: Text[] = [];
  const visit = (node: Node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) nodes.push(child as Text);
      else if (child.nodeType === 1 && !footnoteRegion(child as Element)) visit(child);
    }
  };
  visit(root);
  return nodes;
}

/** The name of the highlight in CSS.highlights, styled by `::highlight()` in globals.css. */
export const PASSAGE_HIGHLIGHT = "laptoplm-passage";

/**
 * Highlights the passage in the rendered text under `root` (the CSS Custom Highlight API:
 * the DOM stays React's) and returns its range, or null when it isn't there. Browsers
 * without the API get the range only, to scroll to.
 */
export function highlightPassage(
  root: Element,
  markdown: string,
): { kind: MatchKind; range: Range } | null {
  const nodes = textNodes(root);
  const match = findPassage(
    nodes.map((node) => node.data),
    markdown,
  );
  if (!match) return null;
  const range = root.ownerDocument.createRange();
  range.setStart(nodes[match.start.segment] as Text, match.start.offset);
  range.setEnd(nodes[match.end.segment] as Text, match.end.offset);
  if (typeof CSS !== "undefined" && "highlights" in CSS) {
    CSS.highlights.set(PASSAGE_HIGHLIGHT, new Highlight(range));
  }
  return { kind: match.kind, range };
}

export function clearPassageHighlight(): void {
  if (typeof CSS !== "undefined" && "highlights" in CSS) {
    CSS.highlights.delete(PASSAGE_HIGHLIGHT);
  }
}
