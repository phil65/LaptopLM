import "server-only";

import { z } from "zod";

import type { ChatCitation } from "@/lib/db/schema";
import { buildStudioContext, type StudioContext } from "@/lib/studio/context";

import { defineStudioJob, type StudioRun } from "./job";
import { flashcardsOptions, type StudioOutputOptions } from "./options";
import {
  FLASHCARD_COUNTS,
  flashcardsContent,
  MAX_BACK,
  MAX_FRONT,
  MAX_STUDY_TITLE,
  normalized,
  type Flashcard,
  type FlashcardsContent,
} from "./study-content";
import {
  citationsOf,
  citedNumbers,
  focusRequest,
  focusRules,
  generateStudy,
  languageRule,
  plainText,
  sourceRules,
  studyOptions,
  studyPrompt,
  studySourceIds,
  type StudyDifficulty,
  type StudyGenerate,
  type StudyJobDeps,
  type StudyLanguage,
} from "./study";

// Flashcards from the studio context (the spec's Studio section, task 5.3): a front (a
// term, a name, a short question) and a back (the answer), each with the passages it
// rests on. Both sides are plain text: the viewer's card is one button.

export type FlashcardsOptions = StudioOutputOptions<"flashcards">;

export const MESSAGES = {
  busy: "Writing the flashcards failed, try again.",
  rejected: "Flashcards couldn't be written from these sources.",
  noSources: "Tick at least one ready source for the flashcards.",
} as const;

const FALLBACK_TITLES: Record<StudyLanguage, string> = {
  en: "Flashcards",
  de: "Karteikarten",
};

// No bounds but the passage numbers' (see quiz.ts); finishFlashcards enforces the sizes.
export const flashcardsModelSchema = z.object({
  title: z.string().describe("a short title for the set, naming its topic"),
  cards: z
    .array(
      z.object({
        front: z
          .string()
          .describe("a term, name, date or short question: plain text, one line"),
        back: z.string().describe("the answer: plain text, one to three sentences"),
        sources: z
          .array(z.number().int().min(1))
          .describe("the numbers n of the passages the back rests on"),
      }),
    )
    .describe("the cards in order"),
});
export type RawFlashcards = z.infer<typeof flashcardsModelSchema>;

const DIFFICULTIES: Record<StudyDifficulty, string> = {
  easy: "easy: the key terms, names and central facts.",
  medium: "medium: key terms and facts, and how and why things happen.",
  hard: "hard: details, exact figures and the connections between ideas and sources.",
};

/** The model's instructions: the number, the difficulty, the language and the rules. */
export function flashcardsInstructions(options: {
  count: number;
  difficulty: StudyDifficulty;
  language: StudyLanguage;
  context: Pick<StudioContext, "boundary" | "mode">;
  focus: boolean;
}): string {
  const { count, difficulty, language, context, focus } = options;
  return [
    "You write flashcards for studying the sources of a research notebook.",
    ...sourceRules(context),
    ...(focus ? focusRules(context.boundary) : []),
    `Write ${count} cards, fewer only if the sources don't carry that many distinct`,
    `ones. Difficulty: ${DIFFICULTIES[difficulty]}`,
    "Each card holds one thing to remember; together they cover the sources' main points,",
    "and no two ask the same thing. front is a term, name, date or short question, at most",
    "one sentence; back answers it in one to three sentences, from the sources, and makes",
    "sense without the front's wording. Both are plain text: no Markdown.",
    languageRule(language),
  ].join(" ");
}

/**
 * The model's answer as stored: texts cleaned and capped, cards without both sides (or
 * repeating another's front) dropped, citations checked; at most `count` cards. Null when
 * no card is left.
 */
export function finishFlashcards(
  raw: RawFlashcards,
  options: { count: number; language: StudyLanguage; passages: readonly ChatCitation[] },
): FlashcardsContent | null {
  const passages = new Map(options.passages.map((passage) => [passage.n, passage]));
  const seen = new Set<string>();
  const cards: Flashcard[] = [];
  for (const item of Array.isArray(raw.cards) ? raw.cards : []) {
    if (cards.length === options.count) break;
    const front = plainText(item.front, MAX_FRONT);
    const back = plainText(item.back, MAX_BACK);
    if (front === "" || back === "" || seen.has(normalized(front))) continue;
    seen.add(normalized(front));
    cards.push({ front, back, citations: citedNumbers(item.sources, passages) });
  }
  if (cards.length === 0) return null;
  const title =
    plainText(raw.title, MAX_STUDY_TITLE) || FALLBACK_TITLES[options.language];
  const parsed = flashcardsContent.safeParse({
    title,
    cards,
    citations: citationsOf(cards, passages),
  });
  return parsed.success ? parsed.data : null;
}

export type GenerateFlashcardsOptions = {
  context: StudioContext;
  options: FlashcardsOptions;
  signal: AbortSignal;
};

/** Flashcards from the studio context, or the job's error. */
export function generateFlashcards(
  { context, options, signal }: GenerateFlashcardsOptions,
  deps: { generate?: StudyGenerate } = {},
): Promise<FlashcardsContent> {
  const count = FLASHCARD_COUNTS[options.amount];
  const focus = focusRequest(options.customize, context.boundary);
  return generateStudy({
    what: "flashcards",
    context,
    instructions: flashcardsInstructions({
      count,
      difficulty: options.difficulty,
      language: options.language,
      context,
      focus: focus !== null,
    }),
    prompt: studyPrompt(context, focus, `Write the flashcards now: ${count} cards.`),
    schema: flashcardsModelSchema,
    finish: (raw) =>
      finishFlashcards(raw, {
        count,
        language: options.language,
        passages: context.passages,
      }),
    messages: MESSAGES,
    signal,
    generate: deps.generate,
  });
}

export function flashcardsRun(deps: StudyJobDeps = {}): StudioRun {
  return async (output, { signal, progress }) => {
    const options = studyOptions(flashcardsOptions, output.options);
    await progress("Reading the sources");
    const context = await (deps.buildContext ?? buildStudioContext)({
      notebookId: output.notebookId,
    });
    await progress("Writing cards");
    const set = await generateFlashcards({ context, options, signal }, deps);
    return { content: set, title: set.title, sourceIds: studySourceIds(context) };
  };
}

export const flashcardsJob = defineStudioJob("flashcards", flashcardsRun());
