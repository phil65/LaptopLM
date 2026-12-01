import "server-only";

import { JobError } from "@/lib/jobs/registry";

// What extraction gives the ingestion job (task 1.6), and the cleaning every path's
// metadata goes through. A source says these things about itself (a page's title, a PDF's
// author): untrusted, shown to users and put into prompts, so each is validated and
// capped here, in one place, whichever converter produced it.

export type ExtractionMeta = {
  title: string | null;
  author: string | null;
  site: string | null;
  // A day (YYYY-MM-DD), the `published_date` column: pages give a day at best.
  publishedAt: string | null;
  // A canonical BCP 47 tag ("en", "de-DE").
  language: string | null;
  // The sniffed type's MIME type (src/lib/sniff.ts), never the one a server claimed.
  contentType: string;
  pageCount: number | null;
  // How the Markdown was made: "readability", "text", "docler:docling",
  // "docler:markitdown", "gemini".
  extraction: string;
  // Where a URL's redirects ended; null for files and text.
  finalUrl: string | null;
};

export type Extraction = {
  // For PDFs with docler's page-break markers still in it: pageMap() (../pages.ts) removes
  // them and returns the pages, before chunking.
  markdown: string;
  meta: ExtractionMeta;
  // The printed label of each physical page of a PDF (../page-labels.ts), when it has any.
  pageLabels?: (string | null)[];
};

// A failure the user sees as the source's error. `retryable` for what may work later
// (the converter busy, a site down); the rest fails the job at once.
export class ExtractionError extends JobError {
  constructor(message: string, options: { retryable?: boolean; cause?: unknown } = {}) {
    super(message, { retryable: options.retryable ?? false, cause: options.cause });
    this.name = "ExtractionError";
  }
}

export const MAX_TITLE = 300;
export const MAX_AUTHOR = 200;
export const MAX_SITE = 100;
// The longest tag BCP 47 implementations must support.
const MAX_LANGUAGE = 35;
// A page number, as in ../pages.ts: anything larger is a broken or hostile claim.
export const MAX_PAGE_COUNT = 100_000;

// Control characters (NUL included, which Postgres refuses in text), zero-width
// characters and the bidi marks, embeddings, overrides and isolates that would reorder
// what is shown around them.
const UNPRINTABLE = /[\p{Cc}\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;

/** A field as shown: printable, whitespace collapsed, at most `max` code points. */
export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value
    .toWellFormed()
    .replaceAll(UNPRINTABLE, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (text === "") return null;
  const points = Array.from(text);
  if (points.length <= max) return text;
  return `${points
    .slice(0, max - 1)
    .join("")
    .trimEnd()}…`;
}

// 2026-11-03, also with slashes or dots (Google Scholar's citation_date: 2017/06/12).
const ISO_DAY = /^(\d{4})[-/.](\d{2})[-/.](\d{2})/;

function validDay(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  // Before printing, or more than a year ahead: a wrong claim, not a publication date.
  if (year < 1450 || year > new Date().getUTCFullYear() + 1) return null;
  return date.toISOString().slice(0, 10);
}

/** The day of a date a source claims (ISO 8601 or what Date.parse reads), else null. */
export function cleanDate(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? null
      : validDay(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
  }
  if (typeof value !== "string") return null;
  const text = value.trim().slice(0, 64);
  // The day as written: converting "2026-11-03T00:30:00+01:00" to UTC would move it.
  const iso = ISO_DAY.exec(text);
  if (iso) return validDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const time = Date.parse(text);
  if (Number.isNaN(time)) return null;
  const date = new Date(time);
  // Without a time ("November 3, 2026") Date.parse means local midnight: the local day is
  // the one written. With a time (and its zone) the day is UTC's, as for a Date.
  if (!/\d:\d\d/.test(text)) {
    return validDay(date.getFullYear(), date.getMonth() + 1, date.getDate());
  }
  return validDay(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

/** A canonical BCP 47 tag ("en_us" → "en-US"), null for anything that isn't one. */
export function cleanLanguage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const tag = value.trim().replaceAll("_", "-");
  if (
    tag === "" ||
    tag.length > MAX_LANGUAGE ||
    !/^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/i.test(tag)
  )
    return null;
  try {
    return Intl.getCanonicalLocales(tag)[0] ?? null;
  } catch {
    return null;
  }
}

export function cleanPageCount(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_PAGE_COUNT
    ? value
    : null;
}

export type RawMeta = {
  title?: unknown;
  author?: unknown;
  site?: unknown;
  publishedAt?: unknown;
  language?: unknown;
  pageCount?: unknown;
};

/** The metadata as stored: each field validated and capped, null where it fails. */
export function cleanMeta(
  raw: RawMeta,
  fixed: Pick<ExtractionMeta, "contentType" | "extraction" | "finalUrl">,
): ExtractionMeta {
  return {
    title: cleanText(raw.title, MAX_TITLE),
    author: cleanText(raw.author, MAX_AUTHOR),
    site: cleanText(raw.site, MAX_SITE),
    publishedAt: cleanDate(raw.publishedAt),
    language: cleanLanguage(raw.language),
    pageCount: cleanPageCount(raw.pageCount),
    ...fixed,
  };
}
