import "server-only";

// docler marks page breaks in its Markdown as `<!-- docler:page_break {"next_page":N} -->`
// (docling: the first one opens page 1). The markers are removed before the text is stored
// and chunked, so the pages are kept as intervals in the cleaned text's coordinates: a
// chunk's offsets then index the stored text and its page at once.

// Where a page starts in the cleaned text; each runs to the next one's start.
export type PageStart = { start: number; page: number };

export type PageMap = { text: string; pages: PageStart[] };

// The whitespace docler puts around a marker goes with it: between blocks one blank line
// keeps them apart, inside a line one space. No `\s*` in front (the text before is trimmed
// instead) and a bounded payload: an unanchored repetition would make a long run of
// whitespace or a stray `{` in a hostile document quadratic.
const MARKER = /<!--\s*docler:page_break\s*(\{[^}]{0,200}\})\s*-->(\s*)/g;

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
    text += slice;
  };
  let last = 0;
  for (const match of markdown.matchAll(MARKER)) {
    const [whole, json = "", after = ""] = match;
    const slice = markdown.slice(last, match.index);
    const content = slice.trimEnd();
    append(content);
    last = match.index + whole.length;
    owe(slice.slice(content.length) + after);
    if (pages.length === 0) pages.push({ start: 0, page: 1 });
    const page = pageOf(json);
    if (page === null) continue;
    const start = text === "" ? 0 : text.length + separator.length;
    const previous = pages.at(-1);
    // A page without text (two markers in a row) leaves nothing to point at.
    if (previous?.start === start) previous.page = page;
    else pages.push({ start, page });
  }
  if (last === 0) return { text: markdown, pages };
  append(markdown.slice(last));
  // Pages after the last text (markers at the end).
  while (pages.length > 1 && (pages.at(-1) as PageStart).start >= text.length)
    pages.pop();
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
