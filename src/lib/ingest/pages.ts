import "server-only";

// docler marks page breaks in its Markdown as `<!-- docler:page_break {"next_page":N} -->`
// (docling: the first one opens page 1). The markers are removed before the text is stored
// and chunked, so the pages are kept as intervals in the cleaned text's coordinates: a
// chunk's offsets then index the stored text and its page at once.

// Where a page starts in the cleaned text; each runs to the next one's start.
export type PageStart = { start: number; page: number };

export type PageMap = { text: string; pages: PageStart[] };

// The whitespace docler puts around a marker goes with it: between blocks one blank line
// keeps them apart, inside a line one space. After it only the rest of its line and the
// line breaks: the next line's indentation (a nested list item, code) is the text's. No
// `\s*` in front (the text before is trimmed instead) and a bounded payload: an unanchored
// repetition would make a long run of whitespace or a stray `{` in a hostile document
// quadratic.
const MARKER = /<!--\s*docler:page_break\s*(\{[^}]{0,200}\})\s*-->([ \t]*\n*)/g;
// Blank lines at the start of the text after a marker (anchored, so linear).
const LEADING_BLANK_LINES = /^(?:[ \t]*\n)+/;

// A page number, not a count: anything larger is a broken or hostile marker.
const MAX_PAGE = 100_000;

function pageOf(json: string): number | null {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  const page =
    typeof data === "object" && data !== null && "next_page" in data
      ? data.next_page
      : null;
  return typeof page === "number" &&
    Number.isInteger(page) &&
    page >= 1 &&
    page <= MAX_PAGE
    ? page
    : null;
}

/**
 * Removes docler's page-break markers from `markdown`. Returns the cleaned text and where
 * each page starts in it; without markers (URLs, text, DOCX, images) there are no pages.
 * A marker with an unreadable page number is removed and keeps the page it is on.
 */
export function pageMap(markdown: string): PageMap {
  const pages: PageStart[] = [];
  let text = "";
  // The separator owed to the next text: none at the start or end, one for several markers.
  let separator = "";
  // The page the markers since the last text opened: it starts where the next text does,
  // so markers without text between them leave no page behind.
  let opened: number | null = null;
  const owe = (space: string) => {
    if (space.includes("\n")) separator = "\n\n";
    else if (space !== "" && separator === "") separator = " ";
  };
  const append = (slice: string) => {
    if (slice.trim() === "") {
      owe(slice);
      return;
    }
    if (text !== "") text += separator;
    separator = "";
    if (opened !== null) {
      const previous = pages.at(-1);
      // Text before the first marker is page 1; at the very start the marker's page wins.
      if (previous?.start === text.length) previous.page = opened;
      else if (previous?.page !== opened)
        pages.push({ start: text.length, page: opened });
      opened = null;
    }
    text += slice;
  };
  // The text from `from` to `to`: after a marker without its leading blank lines (their
  // line breaks are owed as a separator), the indentation of its first line kept.
  const take = (from: number, to: number) => {
    const slice = markdown.slice(from, to);
    if (from === 0) return slice;
    const blank = LEADING_BLANK_LINES.exec(slice)?.[0] ?? "";
    owe(blank);
    return slice.slice(blank.length);
  };
  let last = 0;
  for (const match of markdown.matchAll(MARKER)) {
    const [whole, json = "", after = ""] = match;
    const slice = take(last, match.index);
    const content = slice.trimEnd();
    append(content);
    owe(slice.slice(content.length) + after);
    last = match.index + whole.length;
    if (pages.length === 0) pages.push({ start: 0, page: 1 });
    // A broken marker leaves what the markers before it opened.
    opened = pageOf(json) ?? opened;
  }
  if (last === 0) return { text: markdown, pages };
  // Pages opened after the last text start nowhere.
  append(take(last, markdown.length));
  return { text, pages };
}

/** The page at `offset` of the cleaned text (binary search), null without pages. */
export function pageAt(pages: readonly PageStart[], offset: number): number | null {
  let low = 0;
  let high = pages.length - 1;
  let found: number | null = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const candidate = pages[middle];
    if (candidate === undefined) break;
    if (candidate.start <= offset) {
      found = candidate.page;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}
