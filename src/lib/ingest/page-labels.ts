import "server-only";

import { getDocumentProxy } from "unpdf";

import { boundedPrefix } from "./extract/meta";

// docling numbers the physical pages of a PDF; the numbers printed on them can differ
// (front matter in Roman numerals, a book chapter starting at 231). A PDF that says so
// carries `/PageLabels`, read here with pdf.js. A chunk keeps its physical page and gets
// the label of that page, for citations like "p. 17 (PDF p. 23)".

// A label is the PDF's own claim (untrusted, shown to users): a page number is short.
const MAX_LABEL = 32;
// Units kept before cleaning, per code point of the label (as cleanText does).
const PREFIX_FACTOR = 4;

// pdf.js builds one label per page: a few kilobytes of PDF can claim millions of pages
// (a page tree sharing one leaf). No book needs labels beyond this.
export const MAX_LABELLED_PAGES = 5000;

// Control characters (NUL included, which Postgres refuses in text) and the bidi marks,
// embeddings, overrides and isolates that would reorder a citation around the label.
const UNPRINTABLE = /[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

type LabelledDocument = { numPages: number; getPageLabels(): Promise<string[] | null> };

/**
 * The printed label of each physical page (index 0 is page 1), null where it says nothing
 * the page number doesn't (none, empty, or the same number). Null without labels, for a
 * PDF with more than MAX_LABELLED_PAGES pages, and for a PDF pdf.js can't read: the labels
 * are an extra, the conversion goes on without them.
 */
export async function readPageLabels(pdf: Uint8Array): Promise<(string | null)[] | null> {
  let document: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    // A copy: pdf.js takes the buffer over, and the caller still sends it to docler.
    document = await getDocumentProxy(pdf.slice(), { verbosity: 0 });
    return await labelsOf(document);
  } catch (error) {
    console.warn("Could not read the PDF's page labels", error);
    return null;
  } finally {
    await closeQuietly(document?.loadingTask);
  }
}

/** The normalized labels of an opened document, null past the page cap or without any. */
export async function labelsOf(
  document: LabelledDocument,
): Promise<(string | null)[] | null> {
  if (document.numPages > MAX_LABELLED_PAGES) return null;
  const labels = await document.getPageLabels();
  if (labels === null) return null;
  const result = labels
    .slice(0, MAX_LABELLED_PAGES)
    .map((label, index) => normalizeLabel(label, index + 1));
  return result.some((label) => label !== null) ? result : null;
}

/** A label as shown: printable, whitespace collapsed, at most 32 code points. */
export function normalizeLabel(label: string, page: number): string | null {
  // pdf.js writes a label as long as the PDF asks for (`/St` in Roman numerals): only the
  // start is cleaned, as with other metadata (./extract/meta.ts).
  const text = Array.from(
    boundedPrefix(label, MAX_LABEL * PREFIX_FACTOR)
      .toWellFormed()
      .replaceAll(UNPRINTABLE, " ")
      .replaceAll(/\s+/g, " ")
      .trim(),
  )
    .slice(0, MAX_LABEL)
    .join("")
    .trimEnd();
  return text === "" || text === String(page) ? null : text;
}

// Closing must not turn labels already read, or a null, into an error.
export async function closeQuietly(
  task: { destroy(): Promise<void> } | undefined,
): Promise<void> {
  try {
    await task?.destroy();
  } catch {
    // Nothing left to clean up that the process could act on.
  }
}

/** The label of a physical page (1-based), null without one. */
export function labelFor(
  labels: readonly (string | null)[] | null,
  page: number | null,
): string | null {
  if (labels === null || page === null) return null;
  return labels[page - 1] ?? null;
}
