import { z } from "zod";

// What a quiz's and a flashcard set's job stores as the output's content (task 5.3), and
// what their viewers read: the job checks it with these schemas before storing it, the
// viewer again before showing it (the content is model output, kept as JSONB). Not
// server-only: the viewers import it.

export const MAX_STUDY_TITLE = 120;
export const MAX_QUESTION = 600;
export const MAX_HINT = 300;
export const MAX_OPTION = 300;
export const MAX_EXPLANATION = 800;
export const MAX_FRONT = 300;
export const MAX_BACK = 1000;
// Passages one question or card cites.
export const MAX_CITED = 3;
export const QUIZ_OPTIONS = 4;

// How many the user's "amount" asks for.
export const QUIZ_COUNTS = { fewer: 5, standard: 10, more: 15 } as const;
export const FLASHCARD_COUNTS = { fewer: 10, standard: 20, more: 30 } as const;

const text = (max: number) => z.string().trim().min(1).max(max);

// A passage an item cites, as the chat's citations carry it (ChatCitation): it opens the
// source at the passage, also after the source changed.
export const studyCitation = z.object({
  n: z.number().int().positive(),
  sourceId: z.string().min(1),
  sourceTitle: z.string(),
  page: z.number().int().nullable(),
  pageLabel: z.string().nullable(),
  // A recording's time (seconds); absent in outputs made before there were any.
  seconds: z.number().int().nonnegative().nullish(),
  passage: z.string(),
});
export type StudyCitation = z.infer<typeof studyCitation>;

// The numbers of the passages an item rests on, each in the content's `citations`.
const cited = z.array(z.number().int().positive()).max(MAX_CITED);

export const quizOption = z.object({
  text: text(MAX_OPTION),
  explanation: z.string().trim().max(MAX_EXPLANATION),
  correct: z.boolean(),
});
export type QuizOption = z.infer<typeof quizOption>;

export const quizQuestion = z.object({
  question: text(MAX_QUESTION),
  hint: z.string().trim().max(MAX_HINT),
  options: z
    .array(quizOption)
    .length(QUIZ_OPTIONS)
    .refine((options) => options.filter((option) => option.correct).length === 1, {
      message: "Exactly one option is correct",
    })
    .refine(
      (options) =>
        new Set(options.map((option) => normalized(option.text))).size === QUIZ_OPTIONS,
      { message: "The options are distinct" },
    ),
  citations: cited,
});
export type QuizQuestion = z.infer<typeof quizQuestion>;

// Every number an item cites is one of the content's citations, each listed once.
export function citationsComplete(content: {
  citations: StudyCitation[];
  items: { citations: number[] }[];
}): boolean {
  const numbers = new Set(content.citations.map((citation) => citation.n));
  if (numbers.size !== content.citations.length) return false;
  return content.items.every((item) => item.citations.every((n) => numbers.has(n)));
}

export const quizContent = z
  .object({
    title: text(MAX_STUDY_TITLE),
    questions: z.array(quizQuestion).min(1).max(QUIZ_COUNTS.more),
    citations: z.array(studyCitation),
  })
  .refine(
    (content) =>
      citationsComplete({ citations: content.citations, items: content.questions }),
    { message: "Every cited number is in the citations" },
  );
export type QuizContent = z.infer<typeof quizContent>;

export const flashcard = z.object({
  front: text(MAX_FRONT),
  back: text(MAX_BACK),
  citations: cited,
});
export type Flashcard = z.infer<typeof flashcard>;

export const flashcardsContent = z
  .object({
    title: text(MAX_STUDY_TITLE),
    cards: z.array(flashcard).min(1).max(FLASHCARD_COUNTS.more),
    citations: z.array(studyCitation),
  })
  .refine(
    (content) =>
      citationsComplete({ citations: content.citations, items: content.cards }),
    { message: "Every cited number is in the citations" },
  );
export type FlashcardsContent = z.infer<typeof flashcardsContent>;

/** A text as compared for duplicates: case, spacing and closing punctuation aside. */
export function normalized(value: string): string {
  return value
    .toLowerCase()
    .replaceAll(/\s+/g, " ")
    .replace(/[\s.!?;:,…]+$/u, "")
    .trim();
}
