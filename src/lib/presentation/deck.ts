import { z } from "zod";

// A presentation as it is stored in its output's content (task 5.4): the slides in
// rendering order, so slide i is the i-th PNG (`index` i) the job stored, and the video
// overview (task 5.5) can narrate and show them one by one. Not server-only: the viewer
// reads the content with it. Every text is plain (no Markdown): the Marp Markdown that
// rendered the files is made from it by src/lib/presentation/marp.ts, and kept alongside.

export const MAX_HEADING = 100;
// The title slide's heading.
export const MAX_DECK_TITLE = MAX_HEADING;
export const MAX_SUBTITLE = 160;
export const MAX_BULLET = 220;
export const MAX_BULLETS = 6;
export const MAX_NOTES = 1200;
// Content slides, after the title slide.
export const MAX_CONTENT_SLIDES = 14;
export const MAX_SLIDE_CITATIONS = 6;
const MAX_CITATIONS = MAX_CONTENT_SLIDES * MAX_SLIDE_CITATIONS;

const text = (max: number) => z.string().max(max);

export const deckSlideSchema = z.strictObject({
  // The first slide is the title slide; all others are content slides.
  kind: z.enum(["title", "content"]),
  // The deck's title on the title slide.
  heading: text(MAX_HEADING).min(1),
  // Only on the title slide (empty otherwise).
  subtitle: text(MAX_SUBTITLE),
  bullets: z.array(text(MAX_BULLET).min(1)).max(MAX_BULLETS),
  // What the presenter says: in the PPTX's notes and the viewer; may be empty.
  notes: text(MAX_NOTES),
  // The context passages (their `n`) the slide is made from; see the deck's citations.
  citations: z.array(z.number().int().positive()).max(MAX_SLIDE_CITATIONS),
});
export type DeckSlide = z.infer<typeof deckSlideSchema>;

// A passage as the chat's citations copy it (schema.ChatCitation), so it stays readable
// after its source is changed or removed.
export const deckCitationSchema = z.object({
  n: z.number().int().positive(),
  sourceId: z.string(),
  sourceTitle: z.string(),
  page: z.number().nullable(),
  pageLabel: z.string().nullable(),
  // A recording's time (seconds); absent in decks made before there were any.
  seconds: z.number().int().nonnegative().nullish(),
  passage: z.string(),
});
export type DeckCitation = z.infer<typeof deckCitationSchema>;

export const deckSchema = z.strictObject({
  title: text(MAX_DECK_TITLE).min(1),
  language: z.enum(["en", "de"]),
  slides: z
    .array(deckSlideSchema)
    .min(2)
    .max(MAX_CONTENT_SLIDES + 1)
    .refine(
      (slides) =>
        slides.every((slide, index) => (slide.kind === "title") === (index === 0)),
      "The first slide, and only it, is the title slide",
    ),
  // Every passage a slide cites, in order of `n`.
  citations: z.array(deckCitationSchema).max(MAX_CITATIONS),
});
export type Deck = z.infer<typeof deckSchema>;

// What the job stores: the deck and the Marp Markdown made from it.
export const presentationContentSchema = deckSchema.extend({ markdown: z.string() });
export type PresentationContent = z.infer<typeof presentationContentSchema>;
