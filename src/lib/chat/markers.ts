// The citation markers' pattern, shared by the server's check (./citations.ts) and the
// chat's answer renderer (src/app/notebooks/[id]/chat/answer-chips.ts), so both see the
// same markers. No "server-only": the browser renders the chips.

// A run of adjacent markers (`[1]`, `[1, 2]`, `[1][2]`), with the spaces before it. One
// line only.
export const CITATION_RUN = /([ \t]*)((?:\[\d+(?:[ \t]*,[ \t]*\d+)*\])+)/g;

// One group of a run: `[1, 2]` gives "1, 2".
export const CITATION_GROUP = /\[([^\]]*)\]/g;

/** A group's numbers, as written ("1, 2" → [1, 2]). */
export function groupNumbers(group: string): number[] {
  return group.split(",").map((value) => Number(value.trim()));
}

// For the answers' and the reports' instructions: nothing renders LaTeX, so
// "$\\text{CO}_2$" would show as typed (exploration F10).
export const PLAIN_MATH =
  "Write formulas, units and symbols as plain text with Unicode characters (CO₂e, m², ≤, ×, π), never LaTeX or $…$ math.";
