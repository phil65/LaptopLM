import "server-only";

import { getDocumentProxy } from "unpdf";

// docling numbers the physical pages of a PDF; the numbers printed on them can differ
// (front matter in Roman numerals, a book chapter starting at 231). A PDF that says so
// carries `/PageLabels`, read here with pdf.js. A chunk keeps its physical page and gets
// the label of that page, for citations like "p. 17 (PDF p. 23)".

// A label is the PDF's own claim (untrusted, shown to users): a page number is short.
const MAX_LABEL = 32;

/**
 * The printed label of each physical page (index 0 is page 1), null where it says nothing
 * the page number doesn't (none, empty, or the same number). Null without labels, and for
 * a PDF pdf.js can't read: the labels are an extra, the conversion goes on without them.
 */
export async function readPageLabels(pdf: Uint8Array): Promise<(string | null)[] | null> {
  let document: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    // A copy: pdf.js takes the buffer over, and the caller still sends it to docler.
    document = await getDocumentProxy(pdf.slice(), { verbosity: 0 });
    const labels = await document.getPageLabels();
    if (labels === null) return null;
    const result = labels.map((label, index) => normalize(label, index + 1));
    return result.some((label) => label !== null) ? result : null;
  } catch (error) {
    console.warn("Could not read the PDF's page labels", error);
    return null;
  } finally {
    await document?.loadingTask.destroy();
  }
}

function normalize(label: string, page: number): string | null {
  const text = label.trim().slice(0, MAX_LABEL);
  return text === "" || text === String(page) ? null : text;
}

/** The label of a physical page (1-based), null without one. */
export function labelFor(
  labels: readonly (string | null)[] | null,
  page: number | null,
): string | null {
  if (labels === null || page === null) return null;
  return labels[page - 1] ?? null;
}
