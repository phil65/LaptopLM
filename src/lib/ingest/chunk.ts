import "server-only";

import { type PageStart, pageAt } from "./pages";

// Characters / 4 as the token estimate: chunk sizes only need to be roughly even, for
// retrieval and for the context budget. English and German Markdown run at about four
// characters per token, and an estimate off by half still stays far below the embedding
// model's input limit, so a tokenizer (and its dependency) would buy nothing here.
const CHARS_PER_TOKEN = 4;

export type ChunkOptions = { targetTokens?: number; overlapTokens?: number };

/**
 * `text` is `cleaned.slice(start, end)`; `page` is the page where the chunk's own text
 * starts (after the overlap it repeats from the chunk before), `endPage` the one where it
 * ends (its last character's), both null without pages. A chunk across a page break is
 * cited as "pp. 21–22" (exploration F5).
 */
export type Chunk = {
  text: string;
  start: number;
  end: number;
  page: number | null;
  endPage: number | null;
};

// A span of the text the packer places whole. A heading starts a new chunk; code and tables
// are never the start of an overlap (half a fence or table would be broken Markdown).
type Kind = "heading" | "prose" | "code" | "table";
type Piece = { start: number; end: number; kind: Kind };

// CommonMark: an opening backtick fence's info string has no backtick (else the line is an
// inline code span); a closing fence is the same character, at least as long, and alone
// on its line but for spaces and tabs.
const OPEN_FENCE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const TABLE_ROW = /^\s*\|/;
const BLANK = /^\s*$/;
// The end of a sentence: punctuation (with closing quotes or brackets), then whitespace.
// One punctuation mark, not a run (`[.!?]+`): on a long row of dots, a table of contents'
// leaders, the regex would backtrack quadratically; the last mark of a run matches anyway.
const SENTENCE_END = /[.!?…]["'”’)\]]*\s+/g;
const WHITESPACE = /\s+/g;
const LINE_BREAK = /\n/g;

type Line = { start: number; end: number; text: string };

function lines(text: string): Line[] {
  const result: Line[] = [];
  let start = 0;
  while (start <= text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    result.push({ start, end, text: text.slice(start, end) });
    if (newline === -1) break;
    start = newline + 1;
  }
  return result;
}

// The Markdown blocks: headings, paragraphs (lists included), fenced code, tables; each
// trimmed, so that a chunk starts and ends with text.
function blocks(text: string): Piece[] {
  const all = lines(text);
  const result: Piece[] = [];
  const push = (start: number, end: number, kind: Kind) => {
    const block = trimmed(text, start, end);
    block.kind = kind;
    result.push(block);
  };
  let index = 0;
  while (index < all.length) {
    const line = all[index] as Line;
    if (BLANK.test(line.text)) {
      index++;
      continue;
    }
    if (HEADING.test(line.text)) {
      push(line.start, line.end, "heading");
      index++;
      continue;
    }
    const open = OPEN_FENCE.exec(line.text);
    const fence = open?.[1] ?? open?.[2];
    if (fence !== undefined) {
      let last = index + 1;
      // An unclosed fence runs to the end of the text, as in CommonMark.
      while (last < all.length) {
        const close = CLOSE_FENCE.exec((all[last] as Line).text)?.[1];
        if (close !== undefined && close[0] === fence[0] && close.length >= fence.length)
          break;
        last++;
      }
      last = Math.min(last, all.length - 1);
      push(line.start, (all[last] as Line).end, "code");
      index = last + 1;
      continue;
    }
    const table = TABLE_ROW.test(line.text);
    let last = index;
    while (last + 1 < all.length) {
      const next = (all[last + 1] as Line).text;
      if (BLANK.test(next) || HEADING.test(next) || OPEN_FENCE.test(next)) break;
      if (TABLE_ROW.test(next) !== table) break;
      last++;
    }
    push(line.start, (all[last] as Line).end, table ? "table" : "prose");
    index = last + 1;
  }
  return result;
}

// [start, end) cut after each match of `separator`, the pieces trimmed of whitespace.
function cut(text: string, start: number, end: number, separator: RegExp): Piece[] {
  const result: Piece[] = [];
  let from = start;
  const slice = text.slice(start, end);
  for (const match of slice.matchAll(separator)) {
    const at = start + match.index + match[0].length;
    if (at < end) {
      result.push(trimmed(text, from, at));
      from = at;
    }
  }
  result.push(trimmed(text, from, end));
  return result.filter((piece) => piece.end > piece.start);
}

function trimmed(text: string, start: number, end: number): Piece {
  while (start < end && /\s/.test(text[start] as string)) start++;
  while (end > start && /\s/.test(text[end - 1] as string)) end--;
  return { start, end, kind: "prose" };
}

// Never between the two halves of a surrogate pair (and always past `start`).
function safeCut(text: string, start: number, at: number): number {
  const code = text.charCodeAt(at);
  if (code < 0xdc00 || code > 0xdfff) return at;
  return at - 1 > start ? at - 1 : at + 1;
}

// A block too long for one chunk: by lines, then sentences (prose only), then words, then
// hard cuts.
function split(text: string, piece: Piece, max: number, level = 0): Piece[] {
  if (piece.end - piece.start <= max) return [piece];
  const kind = piece.kind === "heading" ? "prose" : piece.kind;
  if (level === 3) {
    const result: Piece[] = [];
    for (let start = piece.start; start < piece.end;) {
      const end =
        start + max >= piece.end ? piece.end : safeCut(text, start, start + max);
      // A cut line of code or a table row can hold runs of spaces: trimmed, and none blank.
      const part = trimmed(text, start, end);
      part.kind = kind;
      if (part.end > part.start) result.push(part);
      start = end;
    }
    return result;
  }
  const separator = [LINE_BREAK, SENTENCE_END, WHITESPACE][level] as RegExp;
  const parts = cut(text, piece.start, piece.end, separator);
  // Code and tables: lines, then words (a sentence inside them means nothing).
  const deeper = kind === "prose" || level === 2 ? level + 1 : 2;
  return parts.flatMap((part) => split(text, { ...part, kind }, max, deeper));
}

// Where the overlap into the next chunk starts: the earliest sentence or line start, else
// word start, within the last `overlap` characters of the prose at the chunk's end.
function overlapStart(
  text: string,
  chunkStart: number,
  pieces: Piece[],
  overlap: number,
): number | null {
  const last = pieces.at(-1);
  if (last === undefined || last.kind !== "prose" || overlap <= 0) return null;
  let proseStart = last.start;
  for (let index = pieces.length - 1; index >= 0; index--) {
    const piece = pieces[index] as Piece;
    if (piece.kind !== "prose") break;
    proseStart = piece.start;
  }
  const from = Math.max(last.end - overlap, proseStart, chunkStart + 1);
  if (from >= last.end) return null;
  if (from === proseStart) return from;
  // From one character earlier, so a boundary right at `from` is found.
  const window = text.slice(from - 1, last.end);
  const earliest = (separators: RegExp[]) => {
    let best: number | null = null;
    for (const separator of separators) {
      for (const match of window.matchAll(separator)) {
        let at = from - 1 + match.index + match[0].length;
        // A line break may be the first of a blank line, or followed by indentation.
        while (at < last.end && /\s/.test(text[at] as string)) at++;
        if (at >= from && at < last.end) {
          if (best === null || at < best) best = at;
          break;
        }
      }
    }
    return best;
  };
  return earliest([SENTENCE_END, LINE_BREAK]) ?? earliest([WHITESPACE]);
}

/**
 * Splits the cleaned Markdown into chunks of about `targetTokens`, each overlapping the one
 * before by up to `overlapTokens` (not after a heading: a new section needs no context
 * from the last one). Splits on headings, then paragraphs, then lines, sentences and words;
 * a code block or table stays whole up to twice the target. Offsets index `cleaned`.
 */
export function chunk(
  cleaned: string,
  pages: readonly PageStart[],
  { targetTokens = 800, overlapTokens = 100 }: ChunkOptions = {},
): Chunk[] {
  const max = Math.max(1, Math.floor(targetTokens * CHARS_PER_TOKEN));
  const overlap = Math.min(
    Math.floor(overlapTokens * CHARS_PER_TOKEN),
    Math.floor(max / 2),
  );
  // A heading arriving when the chunk is this small joins it: no chunk of a lone heading.
  const minimum = Math.floor(max / 4);

  const pieces = blocks(cleaned).flatMap((block) =>
    block.kind === "code" || block.kind === "table"
      ? split(cleaned, block, max * 2)
      : split(cleaned, block, max),
  );

  const chunks: Chunk[] = [];
  let start = 0;
  // Where the chunk's own text starts: its overlap is the chunk before's, and so is that
  // text's page. A citation points at what the chunk adds (in continuous prose, the
  // overlap would put every chunk on the page before).
  let own = 0;
  let current: Piece[] = [];

  const emit = (end: number) => {
    chunks.push({
      text: cleaned.slice(start, end),
      start,
      end,
      page: pageAt(pages, own),
      // The text is trimmed: its last character is text, not the break after it.
      endPage: pageAt(pages, end - 1),
    });
  };

  for (const piece of pieces) {
    if (current.length > 0) {
      const atHeading = piece.kind === "heading" && piece.start - start >= minimum;
      // A chunk of headings only takes the next piece whatever its size.
      const full =
        piece.end - start > max && current.some((part) => part.kind !== "heading");
      if (atHeading || full) {
        // Cut for size, a heading at the chunk's end belongs to the text after it. (Before a
        // new heading, it is a section of its own: docling marks lone lines as headings.)
        const carried: Piece[] = [];
        if (!atHeading) {
          while (current.length > 1 && current.at(-1)?.kind === "heading") {
            carried.unshift(current.pop() as Piece);
          }
        }
        const end = (current.at(-1) as Piece).end;
        emit(end);
        const next = carried[0] ?? piece;
        // No overlap into a new section, whatever ended the chunk.
        const from =
          next.kind === "heading" ? null : overlapStart(cleaned, start, current, overlap);
        start = from ?? next.start;
        own = next.start;
        current = carried;
      }
    } else {
      start = piece.start;
      own = piece.start;
    }
    current.push(piece);
  }
  const last = current.at(-1);
  if (last !== undefined) emit(last.end);
  return chunks;
}
