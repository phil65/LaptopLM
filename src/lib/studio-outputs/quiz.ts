import "server-only";

import { z } from "zod";

import type { ChatCitation } from "@/lib/db/schema";
import { buildStudioContext, type StudioContext } from "@/lib/studio/context";

import { defineStudioJob, type StudioRun } from "./job";
import { quizOptions, type StudioOutputOptions } from "./options";
import {
  MAX_EXPLANATION,
  MAX_HINT,
  MAX_OPTION,
  MAX_QUESTION,
  MAX_STUDY_TITLE,
  normalized,
  QUIZ_COUNTS,
  QUIZ_OPTIONS,
  quizContent,
  type QuizContent,
  type QuizOption,
  type QuizQuestion,
} from "./study-content";
import {
  citationsOf,
  citedNumbers,
  focusRequest,
  focusRules,
  generateStudy,
  languageRule,
  plainText,
  seededRandom,
  shuffled,
  sourceRules,
  studyOptions,
  studyPrompt,
  studySourceIds,
  studyText,
  type StudyDifficulty,
  type StudyGenerate,
  type StudyJobDeps,
  type StudyLanguage,
} from "./study";

// A multiple-choice quiz from the studio context (the spec's Studio section, task 5.3):
// each question with four options, one correct, a hint, an explanation per option and
// the passages it rests on. The model writes the answer and three wrong ones apart, so
// "exactly one correct" holds by shape; the server shuffles them (models put the answer
// first), seeded with the output's ID, so a retry gives the same order.

export type QuizOptions = StudioOutputOptions<"quiz">;

export const MESSAGES = {
  busy: "Writing the quiz failed, try again.",
  rejected: "A quiz couldn't be written from these sources.",
  noSources: "Tick at least one ready source for the quiz.",
} as const;

const FALLBACK_TITLES: Record<StudyLanguage, string> = { en: "Quiz", de: "Quiz" };
const DISTRACTORS = QUIZ_OPTIONS - 1;

// No bounds in the model's schema but the passage numbers': one overlong text would fail
// the whole call (NoObjectGeneratedError). The prompt asks for the sizes, finishQuiz
// enforces them.
const option = z.object({
  text: z.string().describe("the option itself: plain text, a few words to a sentence"),
  explanation: z.string().describe("one or two sentences: why it is right or wrong"),
});
export const quizModelSchema = z.object({
  title: z.string().describe("a short title for the quiz, naming its topic"),
  questions: z
    .array(
      z.object({
        question: z.string(),
        hint: z.string().describe("a nudge towards the answer that doesn't give it away"),
        answer: option.describe("the one correct answer"),
        distractors: z
          .array(option)
          .describe(`exactly ${DISTRACTORS} wrong answers, each plausible but wrong`),
        sources: z
          .array(z.number().int().min(1))
          .describe("the numbers n of the passages the answer rests on"),
      }),
    )
    .describe("the questions in order"),
});
export type RawQuiz = z.infer<typeof quizModelSchema>;

const DIFFICULTIES: Record<StudyDifficulty, string> = {
  easy: "easy: the central facts, terms and definitions, as the sources state them plainly.",
  medium:
    "medium: facts and understanding mixed: why and how, not only what; wrong answers a" +
    " reader who skimmed could pick.",
  hard:
    "hard: details, connections between passages or sources, and conclusions drawn from" +
    " them; wrong answers close to the right one.",
};

/** The model's instructions: the number, the difficulty, the language and the rules. */
export function quizInstructions(options: {
  count: number;
  difficulty: StudyDifficulty;
  language: StudyLanguage;
  context: Pick<StudioContext, "boundary" | "mode">;
  focus: boolean;
}): string {
  const { count, difficulty, language, context, focus } = options;
  return [
    "You write a multiple-choice quiz that tests how well a reader knows the sources of a",
    "research notebook.",
    ...sourceRules(context),
    ...(focus ? focusRules(context.boundary) : []),
    `Write ${count} questions, fewer only if the sources don't carry that many distinct`,
    `ones. Difficulty: ${DIFFICULTIES[difficulty]}`,
    "Each question tests one important fact, idea or connection; together they cover the",
    "sources' main points, and no two ask the same thing. A question is answerable from",
    'the sources alone and never refers to them by number ("in passage 3").',
    "answer is the one correct option; distractors are exactly three wrong options:",
    "plausible to someone who hasn't read the sources, clearly wrong to someone who has,",
    'about as long and in the same style as the answer. Never "all of the above", "none',
    'of the above" or a second correct option.',
    "Every option has an explanation: for the answer why it is right, for a distractor why",
    "it is wrong, both from the sources. The hint points the way without giving the answer",
    "away.",
    "Options are plain text, a few words to one sentence. The question, hint and",
    "explanations may use Markdown emphasis or code, nothing else: no headings, lists,",
    "links or images.",
    languageRule(language),
  ].join(" ");
}

function finishOption(
  raw: { text?: unknown; explanation?: unknown } | undefined,
  correct: boolean,
): QuizOption | null {
  const text = plainText(raw?.text, MAX_OPTION);
  if (text === "") return null;
  return { text, explanation: studyText(raw?.explanation, MAX_EXPLANATION), correct };
}

/**
 * The model's answer as stored: texts cleaned and capped, questions without a usable
 * answer and three distinct wrong options (or that repeat another) dropped, citations
 * checked, the options shuffled with `seed`; at most `count` questions. Null when no
 * question is left.
 */
export function finishQuiz(
  raw: RawQuiz,
  options: {
    count: number;
    language: StudyLanguage;
    passages: readonly ChatCitation[];
    seed: string;
  },
): QuizContent | null {
  const passages = new Map(options.passages.map((passage) => [passage.n, passage]));
  const random = seededRandom(options.seed);
  const seen = new Set<string>();
  const questions: QuizQuestion[] = [];
  for (const item of Array.isArray(raw.questions) ? raw.questions : []) {
    if (questions.length === options.count) break;
    const question = studyText(item.question, MAX_QUESTION);
    const answer = finishOption(item.answer, true);
    if (question === "" || answer === null || seen.has(normalized(question))) continue;
    const texts = new Set([normalized(answer.text)]);
    const distractors: QuizOption[] = [];
    for (const distractor of Array.isArray(item.distractors) ? item.distractors : []) {
      const wrong = finishOption(distractor, false);
      if (wrong === null || texts.has(normalized(wrong.text))) continue;
      texts.add(normalized(wrong.text));
      distractors.push(wrong);
      if (distractors.length === DISTRACTORS) break;
    }
    if (distractors.length < DISTRACTORS) continue;
    seen.add(normalized(question));
    questions.push({
      question,
      hint: studyText(item.hint, MAX_HINT),
      options: shuffled([answer, ...distractors], random),
      citations: citedNumbers(item.sources, passages),
    });
  }
  if (questions.length === 0) return null;
  const title =
    plainText(raw.title, MAX_STUDY_TITLE) || FALLBACK_TITLES[options.language];
  const parsed = quizContent.safeParse({
    title,
    questions,
    citations: citationsOf(questions, passages),
  });
  return parsed.success ? parsed.data : null;
}

export type GenerateQuizOptions = {
  context: StudioContext;
  options: QuizOptions;
  // The output's ID: the options' order follows from it.
  seed: string;
  signal: AbortSignal;
};

/** A quiz from the studio context, or the job's error. */
export function generateQuiz(
  { context, options, seed, signal }: GenerateQuizOptions,
  deps: { generate?: StudyGenerate } = {},
): Promise<QuizContent> {
  const count = QUIZ_COUNTS[options.amount];
  const focus = focusRequest(options.customize, context.boundary);
  return generateStudy({
    what: "quiz",
    context,
    instructions: quizInstructions({
      count,
      difficulty: options.difficulty,
      language: options.language,
      context,
      focus: focus !== null,
    }),
    prompt: studyPrompt(context, focus, `Write the quiz now: ${count} questions.`),
    schema: quizModelSchema,
    finish: (raw) =>
      finishQuiz(raw, {
        count,
        language: options.language,
        passages: context.passages,
        seed,
      }),
    messages: MESSAGES,
    signal,
    generate: deps.generate,
  });
}

export function quizRun(deps: StudyJobDeps = {}): StudioRun {
  return async (output, { signal, progress }) => {
    const options = studyOptions(quizOptions, output.options);
    await progress("Reading the sources");
    const context = await (deps.buildContext ?? buildStudioContext)({
      notebookId: output.notebookId,
    });
    await progress("Writing questions");
    const quiz = await generateQuiz({ context, options, seed: output.id, signal }, deps);
    return { content: quiz, title: quiz.title, sourceIds: studySourceIds(context) };
  };
}

export const quizJob = defineStudioJob("quiz", quizRun());
