import { formatTimestamp } from "./timestamps";

// Where a citation points, as the app writes it everywhere (chips, viewers, copied
// answers, exported notes). No server-only imports: the browser shows it too.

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
