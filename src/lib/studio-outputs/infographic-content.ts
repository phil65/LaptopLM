import { z } from "zod";

import { MAX_CITED, studyCitation } from "./study-content";

// What an infographic's job stores as the output's content (task 5.6), and what its
// viewer reads: the brief the image was drawn from (title, facts with the passages they
// rest on, layout) and the image's size. The image is the output's file; the brief is
// its text version (the alt text, the facts with their sources). Model output, kept as
// JSONB: checked with this schema before it is stored and again before it is shown. Not
// server-only: the viewer imports it.

export const MAX_INFOGRAPHIC_TITLE = 80;
export const MAX_FIGURE = 24;
export const MAX_FACT_LABEL = 80;
export const MAX_FACT_DETAIL = 160;
export const MIN_FACTS = 3;
export const MAX_FACTS = 6;

// How many facts each level of detail asks for (the spec: 4 to 6).
export const FACT_COUNTS = { concise: 4, standard: 5, detailed: 6 } as const;
export type InfographicDetail = keyof typeof FACT_COUNTS;

export const INFOGRAPHIC_LAYOUTS = [
  "grid",
  "timeline",
  "comparison",
  "process",
  "ranking",
] as const;
export type InfographicLayout = (typeof INFOGRAPHIC_LAYOUTS)[number];

export const ASPECT_RATIOS = {
  square: "1:1",
  portrait: "3:4",
  landscape: "16:9",
} as const;
export type InfographicOrientation = keyof typeof ASPECT_RATIOS;

const text = (max: number) => z.string().trim().min(1).max(max);

export const infographicFact = z.object({
  // The number that carries the fact, drawn large: "40%", "1.2 TW", "1998".
  figure: text(MAX_FIGURE),
  label: text(MAX_FACT_LABEL),
  detail: z.string().trim().max(MAX_FACT_DETAIL),
  citations: z.array(z.number().int().positive()).max(MAX_CITED),
});
export type InfographicFact = z.infer<typeof infographicFact>;

export const infographicContent = z
  .object({
    title: text(MAX_INFOGRAPHIC_TITLE),
    facts: z.array(infographicFact).min(MIN_FACTS).max(MAX_FACTS),
    layout: z.enum(INFOGRAPHIC_LAYOUTS),
    orientation: z.enum(["square", "portrait", "landscape"]),
    // The stored image's pixels, so the viewer reserves its space before it loads.
    image: z.object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    }),
    citations: z.array(studyCitation),
  })
  .refine(
    (content) => {
      const numbers = new Set(content.citations.map((citation) => citation.n));
      return (
        numbers.size === content.citations.length &&
        content.facts.every((fact) => fact.citations.every((n) => numbers.has(n)))
      );
    },
    { message: "Every cited number is in the citations" },
  );
export type InfographicContent = z.infer<typeof infographicContent>;

/** The image's text alternative: its title and each fact, as the image shows them. */
export function infographicAlt(
  content: Pick<InfographicContent, "title" | "facts">,
): string {
  const facts = content.facts.map((fact) => `${fact.figure} ${fact.label}`);
  return `Infographic: ${content.title}. ${facts.join("; ")}.`;
}
