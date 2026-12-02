import type { ZodError } from "zod";

// How the sources panel's Server Actions turn a refused input into messages for the
// form: per URL line, per field, or one for the whole request. Apart from the actions
// ("use server" files export only async functions) so it's tested on its own.

// A URL to a local or private address (localhost, 10.x, a name resolving there): refused
// when added, or by the guarded fetch (src/lib/fetch/guarded.ts) if its name resolves
// there. Which range it hit stays unsaid. It never works, so the panel offers no Retry
// (exploration F13).
export const PRIVATE_ADDRESS = "Local and private addresses aren't allowed.";

/** Whether a failed source's Retry could ever work. */
export function canRetry(error: string | null): boolean {
  return error !== PRIVATE_ADDRESS;
}

export type LineError = { index: number; message: string };

/**
 * addUrlSources' issues, by the URL they name (`path[0]` is its index in the list sent).
 * Issues about the list itself (none, too many) have no index: the first of them is the
 * request's error.
 */
export function urlIssues(error: ZodError): { lines: LineError[]; error: string | null } {
  const lines: LineError[] = [];
  let general: string | null = null;
  for (const issue of error.issues) {
    const index = issue.path[0];
    if (typeof index === "number") {
      // One message per line: a URL can fail several checks, the first says enough.
      if (!lines.some((line) => line.index === index)) {
        lines.push({ index, message: issue.message });
      }
    } else {
      general ??= issue.message;
    }
  }
  return { lines, error: general };
}

/** The first message per field (`path[0]`), and the first without a field. */
export function fieldIssues<K extends string>(
  error: ZodError,
  fields: readonly K[],
): { fields: Partial<Record<K, string>>; error: string | null } {
  const found: Partial<Record<K, string>> = {};
  let general: string | null = null;
  for (const issue of error.issues) {
    const field = issue.path[0];
    if (typeof field === "string" && (fields as readonly string[]).includes(field)) {
      found[field as K] ??= issue.message;
    } else {
      general ??= issue.message;
    }
  }
  return { fields: found, error: general };
}
