import "server-only";

import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

import type { FetchedResource, GuardedFetchOptions } from "@/lib/fetch/guarded";
import { FetchRefused, guardedFetch } from "@/lib/fetch/guarded";

import { safeLinkTarget } from "./markdown";
import type { RawMeta } from "./meta";
import {
  ExtractionError,
  MAX_AUTHOR,
  MAX_SITE,
  MAX_TITLE,
  firstDate,
  firstLanguage,
  firstText,
} from "./meta";
import { decodeText } from "./text";

// A web page becomes Markdown: linkedom parses it, Readability finds the article, Turndown
// writes it as Markdown. linkedom is a plain DOM parser: it runs no script and loads
// nothing (no images, styles, frames), so a hostile page can't make the worker do
// anything; happy-dom and jsdom with scripts could (docs/reviews/2026-12-01-m1-plan.md,
// finding 1). Images become their alt text: the Markdown never makes a browser load
// another site's image.

export type Fetcher = (
  url: string,
  options?: GuardedFetchOptions,
) => Promise<FetchedResource>;

// Below this a page with signs of client-side rendering (clientRendered) is a shell a
// script fills in, or a bot check (the AWS WAF challenge EUR-Lex and the European
// Parliament answer with HTTP 202): no source. A short page without them is just short
// (example.com, issue #1) and is kept.
export const MIN_TEXT_CHARS = 500;

export const NEEDS_JAVASCRIPT = "This page needs JavaScript to show its content.";
export const EMPTY_PAGE = "This page has no text.";

// The guarded fetch's refusals that may work later (a name that doesn't resolve is
// almost always a typo).
const TRANSIENT = new Set(["unreachable", "timeout", "broken-response"]);

/** guardedFetch, its refusals as the source's error (retried when they may pass). */
export async function fetchUrl(
  url: string,
  options: GuardedFetchOptions & { fetch?: Fetcher } = {},
): Promise<FetchedResource> {
  const { fetch = guardedFetch, ...rest } = options;
  try {
    return await fetch(url, rest);
  } catch (error) {
    if (!(error instanceof FetchRefused)) throw error;
    const retryable =
      TRANSIENT.has(error.reason) ||
      (error.reason === "http-error" &&
        error.status !== undefined &&
        (error.status === 408 || error.status === 429 || error.status >= 500));
    throw new ExtractionError(error.message, { retryable, cause: error });
  }
}

export type HtmlExtraction = {
  markdown: string;
  meta: RawMeta;
  textLength: number;
  /** The page shows signs of being filled in by a script (clientRendered). */
  clientRendered: boolean;
};

type Element = ReturnType<typeof parseHTML>["document"]["documentElement"];

function metaContent(document: Document, ...keys: string[]): string | null {
  for (const key of keys) {
    for (const element of document.querySelectorAll(
      `meta[name="${key}"], meta[property="${key}"]`,
    )) {
      const value = element.getAttribute("content")?.trim();
      if (value) return value;
    }
  }
  return null;
}

function metaContents(document: Document, key: string): string[] {
  return Array.from(document.querySelectorAll(`meta[name="${key}"]`))
    .map((element) => element.getAttribute("content")?.trim() ?? "")
    .filter((value) => value !== "");
}

// A profile link is no author name (article:author often is one).
function personName(value: string | null | undefined): string | null {
  const name = value?.trim();
  if (!name || /^https?:\/\//i.test(name)) return null;
  return name;
}

// Google Scholar's tags (arXiv, journals, repositories) name every author of a paper.
const MAX_LISTED_AUTHORS = 5;

// They write "Last, First"; a list of those would be ambiguous with commas between.
function firstLast(name: string): string {
  const parts = name.split(",");
  return parts.length === 2 ? `${parts[1]!.trim()} ${parts[0]!.trim()}`.trim() : name;
}

function citationAuthors(document: Document): string | null {
  const names = metaContents(document, "citation_author").map(firstLast);
  if (names.length === 0) return null;
  const listed = names.slice(0, MAX_LISTED_AUTHORS).join(", ");
  return names.length > MAX_LISTED_AUTHORS ? `${listed} et al.` : listed;
}

/** A URL's host without `www.`, a site's name of last resort. */
export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

// What the page says about itself, before Readability changes the document. The
// citation tags first (precise where a page has them), then Readability's choice (JSON-LD,
// OpenGraph, Dublin Core, <title>), then OpenGraph and plain meta tags.
function pageMeta(document: Document) {
  return {
    citationTitle: metaContent(document, "citation_title"),
    citationAuthor: citationAuthors(document),
    citationDate: metaContent(document, "citation_publication_date", "citation_date"),
    ogTitle: metaContent(document, "og:title", "twitter:title"),
    title: document.querySelector("title")?.textContent ?? null,
    author: personName(metaContent(document, "author", "article:author", "dc.creator")),
    site: metaContent(document, "og:site_name", "application-name"),
    published: metaContent(
      document,
      "article:published_time",
      "datePublished",
      "date",
      "dc.date",
      "dcterms.created",
    ),
    locale: metaContent(document, "og:locale", "content-language"),
  };
}

// A link's target: absolute, and only where a reader can follow it safely; anything else
// (javascript:, data:, a fragment) keeps just its text.
function linkTarget(href: string | null, base: string): string | null {
  if (!href || href.trim().startsWith("#")) return null;
  try {
    return safeLinkTarget(new URL(href.trim(), base));
  } catch {
    return null;
  }
}

type Node = TurndownService.Node;

function tableOf(node: Node): Node | null {
  let current: Node | null = node.parentNode as Node | null;
  while (current && current.nodeName !== "TABLE")
    current = current.parentNode as Node | null;
  return current;
}

// The table's first row of its own (not a nested table's), looked up once per table.
function firstRowOf(table: Node, cache: WeakMap<Node, Node | null>): Node | null {
  if (cache.has(table)) return cache.get(table) ?? null;
  let first: Node | null = null;
  for (const row of (table as unknown as Element).querySelectorAll("tr")) {
    if (tableOf(row as unknown as Node) === table) {
      first = row as unknown as Node;
      break;
    }
  }
  cache.set(table, first);
  return first;
}

function cellCount(row: Node): number {
  return Array.from(row.childNodes).filter(
    (child) => child.nodeName === "TD" || child.nodeName === "TH",
  ).length;
}

// What holds no text worth keeping: removed from the article before it is measured and
// converted (Readability drops most of it already).
const REMOVED = [
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "object",
  "embed",
  "canvas",
  "video",
  "audio",
  "form",
  "button",
  "select",
  "textarea",
  "input",
  "svg",
].join(", ");

// A body with scripts and at most this much text of its own is a shell ("Loading…"); so
// is an app root with no more than that.
const SHELL_TEXT_CHARS = 100;
// The elements single-page apps mount into (React, Next.js, Nuxt, Gatsby, Angular, Vue).
const APP_ROOTS = ["#root", "#app", "#__next", "#__nuxt", "#___gatsby", "app-root"].join(
  ", ",
);
// Script types that hold data, not code (JSON-LD, import maps, templates).
const DATA_SCRIPT = /json|template|importmap|speculationrules/i;
const REMOVED_TAGS = new Set(REMOVED.split(", ").map((tag) => tag.toUpperCase()));

type DomNode = { nodeType: number; nodeName: string; nodeValue: string | null };

// The text outside REMOVED elements, in one walk that skips their subtrees: an
// `element.closest` per removed element would be O(elements × depth) on a hostile page
// (Gemini review 1), and summing their lengths apart counts the spaces between them
// (review 2).
function ownText(root: DomNode): string {
  const parts: string[] = [];
  const stack: DomNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.nodeType === 3) {
      parts.push(node.nodeValue ?? "");
    } else if (node.nodeType === 1 && !REMOVED_TAGS.has(node.nodeName.toUpperCase())) {
      const children = (node as unknown as { childNodes: ArrayLike<DomNode> }).childNodes;
      for (let index = children.length - 1; index >= 0; index--)
        stack.push(children[index]!);
    }
  }
  return parts.join(" ");
}

function isShell(node: unknown): boolean {
  return collapsedLength(ownText(node as DomNode)) <= SHELL_TEXT_CHARS;
}

// Signs that a script fills the page in: a <noscript> that asks for JavaScript, or code
// with an app root or a body that has (almost) no text of its own. Read before
// Readability changes the document; only asked about pages with too little article text.
function clientRendered(document: ReturnType<typeof parseHTML>["document"]): boolean {
  const asksForScript = Array.from(document.querySelectorAll("noscript")).some(
    (element) => /javascript/i.test(element.textContent ?? ""),
  );
  if (asksForScript) return true;
  const code = Array.from(document.querySelectorAll("script")).some(
    (element) => !DATA_SCRIPT.test(element.getAttribute("type") ?? ""),
  );
  if (!code) return false;
  if (Array.from(document.querySelectorAll(APP_ROOTS)).some(isShell)) return true;
  return !document.body || isShell(document.body);
}

// A wiki's editing and citation chrome inside the article (MediaWiki's classes).
const PAGE_NOISE = [".mw-editsection", "sup.reference", "sup.noprint"].join(", ");

function createTurndown(base: string): TurndownService {
  const firstRows = new WeakMap<Node, Node | null>();
  const service = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
  });
  // Turndown escapes `[` in text but not `!`: a text ending in `!` right before a link
  // would turn the link into an image (`!` + `[chart](https://…/pixel.png)`).
  const escape = service.escape.bind(service);
  service.escape = (text: string) => escape(text).replace(/!$/, "\\!");
  // Rules added later win over Turndown's own.
  service.addRule("imageAsAltText", {
    filter: "img",
    // Escaped: an alt text of `[x](https://…)` stays text, not a link or an image.
    replacement: (_content, node) =>
      service.escape(
        ((node as HTMLElement).getAttribute("alt") ?? "").replaceAll(/\s+/g, " ").trim(),
      ),
  });
  service.addRule("safeLink", {
    filter: (node) => node.nodeName === "A",
    replacement: (content, node) => {
      const target = linkTarget((node as HTMLElement).getAttribute("href"), base);
      const text = content.trim();
      if (text === "") return "";
      return target ? `[${text}](${target})` : content;
    },
  });
  // MathML: its TeX when it carries one (alttext, a TeX annotation), else its text, as
  // code, so neither runs into the words around it nor reads as Markdown.
  service.addRule("math", {
    filter: (node) => node.nodeName.toLowerCase() === "math",
    replacement: (_content, node) => {
      const element = node as HTMLElement;
      const tex =
        element.getAttribute("alttext") ??
        element.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
      const formula = (tex ?? element.textContent ?? "")
        .replaceAll(/\s+/g, " ")
        .replaceAll("`", "'")
        .trim();
      if (formula === "") return "";
      return element.getAttribute("display") === "block"
        ? `\n\n\`\`\`\n${formula}\n\`\`\`\n\n`
        : `\`${formula}\``;
    },
  });
  // GitHub-flavoured tables (remark-gfm renders them): the first row is the header. Cells
  // stay on one line; a colspan leaves a row short, which GFM tolerates.
  service.addRule("tableCell", {
    filter: ["th", "td"],
    replacement: (content) =>
      ` ${content.replaceAll(/\s+/g, " ").trim().replaceAll("|", "\\|")} |`,
  });
  service.addRule("tableRow", {
    filter: "tr",
    replacement: (content, node) => {
      const table = tableOf(node);
      const separator =
        table && firstRowOf(table, firstRows) === node
          ? `\n|${" --- |".repeat(Math.max(cellCount(node), 1))}`
          : "";
      return `\n|${content}${separator}`;
    },
  });
  service.addRule("tableSection", {
    filter: ["thead", "tbody", "tfoot"],
    replacement: (content) => content,
  });
  service.addRule("table", {
    filter: "table",
    replacement: (content) => `\n\n${content.trim()}\n\n`,
  });
  return service;
}

// A page's own navigation that Readability kept with the article, as Turndown wrote it: a
// paragraph at the very start made of nothing but links with short texts, side by side
// or between pipes (arXiv: "[View PDF](…) [HTML (experimental)](…)"). Conservative:
// two links at least (one alone may be the article's title or a reference), each text a
// menu item's (a few words), at most the first three such paragraphs, never all of the
// text. Not between dots or commas: a byline of linked names looks like that (review of
// this package, 7). A link text may hold Turndown's escapes; a target with parentheses
// doesn't match, and its paragraph stays. Only short paragraphs are looked at: a menu row
// is, and a long one of brackets would make the link pattern quadratic (review, 2).
const NAV_LINK = /\[((?:\\.|[^\]\\\n])+)\]\((?:[^()\s\\]|\\.)+\)/g;
const NAV_SEPARATORS = /^[\s|]*$/;
const MAX_NAV_BLOCK = 1000;
const MAX_NAV_TEXT = 40;
const MAX_NAV_WORDS = 4;
const MAX_NAV_BLOCKS = 3;
const BLOCK_END = /\n[ \t]*\n\s*/g;

function isNavigation(block: string): boolean {
  if (block.length > MAX_NAV_BLOCK) return false;
  const links = Array.from(block.matchAll(NAV_LINK), (match) =>
    match[1]!.replaceAll(/\\(.)/g, "$1").trim(),
  );
  if (links.length < 2) return false;
  const short = links.every(
    (text) => text.length <= MAX_NAV_TEXT && text.split(/\s+/).length <= MAX_NAV_WORDS,
  );
  return short && NAV_SEPARATORS.test(block.replaceAll(NAV_LINK, ""));
}

/** The Markdown without leading paragraphs that are only a row of navigation links. */
export function withoutLeadingNavigation(markdown: string): string {
  let start = 0;
  for (let dropped = 0; dropped < MAX_NAV_BLOCKS; dropped++) {
    BLOCK_END.lastIndex = start;
    const end = BLOCK_END.exec(markdown);
    // The last paragraph stays, whatever it is.
    if (!end || !isNavigation(markdown.slice(start, end.index))) break;
    start = end.index + end[0].length;
  }
  return markdown.slice(start);
}

function collapsedLength(text: string | null | undefined): number {
  return (text ?? "").replaceAll(/\s+/g, " ").trim().length;
}

// Readability's work grows faster than the page: a few hundred thousand elements stall it
// for many seconds, and deep nesting is worse (2,000 nested <div>s take 10 s; Turndown
// recurses per level). Real pages stay far below both: Wikipedia's long articles have
// about 10,000 elements, 30 levels deep.
export const MAX_ELEMENTS = 100_000;
export const MAX_DEPTH = 500;
// linkedom builds every element before checkSize can count them: 10 MB of `<a>` take
// over a gigabyte (security review INPUT-4). Tags are counted in the text first; an
// element is two at most, and a page's own `<` in scripts and text leave room.
export const MAX_TAGS = 4 * MAX_ELEMENTS;

export const TOO_LARGE = "This page is too large or too deeply nested to read.";
export const UNREADABLE = "This page couldn't be read.";

// Counted in one pass, in document order (a parent before its children).
function checkSize(document: ReturnType<typeof parseHTML>["document"]): void {
  const elements = document.querySelectorAll("*");
  if (elements.length > MAX_ELEMENTS) throw new ExtractionError(TOO_LARGE);
  const depths = new Map<unknown, number>();
  for (const element of elements) {
    const depth = (depths.get(element.parentNode) ?? 0) + 1;
    if (depth > MAX_DEPTH) throw new ExtractionError(TOO_LARGE);
    depths.set(element, depth);
  }
}

function tooManyTags(html: string): boolean {
  let count = 0;
  for (let at = html.indexOf("<"); at !== -1; at = html.indexOf("<", at + 1)) {
    if (++count > MAX_TAGS) return true;
  }
  return false;
}

function convert(html: string, pageUrl: string): HtmlExtraction {
  if (tooManyTags(html)) throw new ExtractionError(TOO_LARGE);
  const { document } = parseHTML(html);
  checkSize(document);
  const own = pageMeta(document as unknown as Document);
  const baseHref = document.querySelector("base[href]")?.getAttribute("href");
  const base = linkTarget(baseHref ?? null, pageUrl) ?? pageUrl;
  const lang = document.documentElement?.getAttribute("lang");
  const scripted = clientRendered(document);

  // Wikipedia's "[edit]" links and reference marks ("[26]"), which the passages would
  // show (exploration F8). Before Readability: it drops the classes that name them.
  for (const element of Array.from(document.querySelectorAll(PAGE_NOISE))) {
    element.remove();
  }
  // The element itself, not its HTML: Turndown reads the DOM, nothing is parsed twice.
  const article = new Readability<Element>(document as unknown as Document, {
    serializer: (node) => node as unknown as Element,
    // checkSize counted already; this is Readability's own guard, should it count more.
    maxElemsToParse: MAX_ELEMENTS,
  }).parse();
  // Each candidate cleaned before the next is tried: an empty one doesn't hide the rest.
  const meta: RawMeta = {
    title: firstText(
      MAX_TITLE,
      own.citationTitle,
      article?.title,
      own.ogTitle,
      own.title,
    ),
    author: firstText(
      MAX_AUTHOR,
      own.citationAuthor,
      personName(article?.byline),
      own.author,
    ),
    site: firstText(MAX_SITE, article?.siteName, own.site, hostOf(pageUrl)),
    publishedAt: firstDate(own.citationDate, article?.publishedTime, own.published),
    language: firstLanguage(article?.lang, lang, own.locale),
  };
  const content = article?.content;
  if (!content) return { markdown: "", meta, textLength: 0, clientRendered: scripted };
  // Measured as converted: text in what Turndown would drop (a long <noscript>, a <select>
  // of countries) doesn't make a page an article.
  for (const element of Array.from(content.querySelectorAll(REMOVED))) element.remove();
  const markdown = withoutLeadingNavigation(
    createTurndown(base).turndown(content as unknown as Node),
  );
  return {
    markdown,
    meta,
    textLength: collapsedLength(content.textContent),
    clientRendered: scripted,
  };
}

/** A page's article as Markdown and what the page says about itself. */
export function htmlToMarkdown(html: string, pageUrl: string): HtmlExtraction {
  try {
    return convert(html, pageUrl);
  } catch (error) {
    if (error instanceof ExtractionError) throw error;
    // A page the parser or converter can't take (a stack overflow, Readability's
    // element limit): the same page fails the same way again.
    console.warn("Could not convert a page", error);
    throw new ExtractionError(UNREADABLE, { cause: error });
  }
}

export type PageConverter = (
  html: string,
  pageUrl: string,
) => HtmlExtraction | Promise<HtmlExtraction>;

/**
 * A fetched page (HTML) as Markdown. Too little text fails as a page that needs JS when
 * the page shows signs of client-side rendering; a short page without them is kept, an
 * empty one fails as such. The
 * worker converts in a child process (../isolated.ts, through ./index.ts); htmlToMarkdown
 * converts in this one.
 */
export async function extractHtml(
  resource: FetchedResource,
  convertPage: PageConverter = htmlToMarkdown,
): Promise<HtmlExtraction> {
  const html = decodeText(resource.bytes, resource.headers.get("content-type"), {
    html: true,
  });
  const result = await convertPage(html, resource.finalUrl);
  if (result.textLength >= MIN_TEXT_CHARS) return result;
  // 202 Accepted for a page: a bot check's answer (AWS WAF), whatever its HTML shows.
  if (result.clientRendered || resource.status === 202) {
    throw new ExtractionError(NEEDS_JAVASCRIPT);
  }
  if (result.textLength === 0 || result.markdown.trim() === "") {
    throw new ExtractionError(EMPTY_PAGE);
  }
  return result;
}
