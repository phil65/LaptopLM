import "server-only";

import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

import type { FetchedResource, GuardedFetchOptions } from "@/lib/fetch/guarded";
import { FetchRefused, guardedFetch } from "@/lib/fetch/guarded";

import type { RawMeta } from "./meta";
import { ExtractionError } from "./meta";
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

// Below this the page is a shell a script fills in (or a bot check, like the AWS WAF
// challenge EUR-Lex and the European Parliament answer with HTTP 202): no source.
export const MIN_TEXT_CHARS = 500;

export const NEEDS_JAVASCRIPT = "This page needs JavaScript to show its content.";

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

export type HtmlExtraction = { markdown: string; meta: RawMeta; textLength: number };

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
  if (!value || /^https?:\/\//i.test(value.trim())) return null;
  return value;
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
  let url: URL;
  try {
    url = new URL(href.trim(), base);
  } catch {
    return null;
  }
  if (!["http:", "https:", "mailto:"].includes(url.protocol)) return null;
  // Markdown ends the target at a space or an unbalanced parenthesis.
  return url.href.replaceAll("(", "%28").replaceAll(")", "%29").replaceAll(" ", "%20");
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

function createTurndown(base: string): TurndownService {
  const firstRows = new WeakMap<Node, Node | null>();
  const service = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
  });
  // Readability drops most of these; whatever is left holds no text worth keeping.
  service.remove([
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
  ]);
  // Not in the HTML element map: a name filter can't say it.
  service.remove((node) => node.nodeName.toLowerCase() === "svg");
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
  // GitHub-flavoured tables (remark-gfm renders them): the first row is the header. Cells
  // stay on one line; a colspan leaves a row short, which GFM tolerates.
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

function collapsedLength(text: string | null | undefined): number {
  return (text ?? "").replaceAll(/\s+/g, " ").trim().length;
}

/** A page's article as Markdown and what the page says about itself. */
export function htmlToMarkdown(html: string, pageUrl: string): HtmlExtraction {
  const { document } = parseHTML(html);
  const own = pageMeta(document as unknown as Document);
  const baseHref = document.querySelector("base[href]")?.getAttribute("href");
  const base = linkTarget(baseHref ?? null, pageUrl) ?? pageUrl;
  const lang = document.documentElement?.getAttribute("lang");

  // The element itself, not its HTML: Turndown reads the DOM, nothing is parsed twice.
  const article = new Readability<Element>(document as unknown as Document, {
    serializer: (node) => node as unknown as Element,
  }).parse();
  const meta: RawMeta = {
    title: own.citationTitle ?? article?.title ?? own.ogTitle ?? own.title,
    author: own.citationAuthor ?? personName(article?.byline) ?? own.author,
    site: article?.siteName ?? own.site ?? hostOf(pageUrl),
    publishedAt: own.citationDate ?? article?.publishedTime ?? own.published,
    language: article?.lang ?? lang ?? own.locale,
  };
  if (!article?.content) return { markdown: "", meta, textLength: 0 };
  const markdown = createTurndown(base).turndown(article.content as unknown as Node);
  return { markdown, meta, textLength: collapsedLength(article.textContent) };
}

/** A fetched page (HTML) as Markdown; too little text fails as a page that needs JS. */
export function extractHtml(resource: FetchedResource): HtmlExtraction {
  const html = decodeText(resource.bytes, resource.headers.get("content-type"));
  const result = htmlToMarkdown(html, resource.finalUrl);
  if (result.textLength < MIN_TEXT_CHARS) throw new ExtractionError(NEEDS_JAVASCRIPT);
  return result;
}
