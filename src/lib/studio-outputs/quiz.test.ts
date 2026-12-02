import { describe, expect, test } from "bun:test";

import { claimOutputJob, outputRow, setup } from "../../../test/studio-outputs";

import { createAi } from "@/lib/ai";
import { mockModels } from "@/lib/ai/mock";
import { getDb, schema } from "@/lib/db";
import type { ChatCitation } from "@/lib/db/schema";
import { createRegistry } from "@/lib/jobs/registry";
import { runJob } from "@/lib/jobs/worker";
import type { StudioContext } from "@/lib/studio/context";

import { flashcardsRun } from "./flashcards";
import { defineStudioJob } from "./job";
import { quizOptions } from "./options";
import { createStudioOutput } from "./queries";
import {
  finishQuiz,
  generateQuiz,
  MESSAGES,
  quizInstructions,
  quizRun,
  type RawQuiz,
} from "./quiz";
import { flashcardsContent, normalized, quizContent } from "./study-content";
import type { StudyGenerate } from "./study";

const BOUNDARY = "0123456789abcdef";

const passage = (n: number): ChatCitation => ({
  n,
  sourceId: `source-${n}`,
  sourceTitle: `Source ${n}`,
  page: null,
  pageLabel: null,
  passage: `Passage ${n}.`,
});
const PASSAGES = [passage(1), passage(2)];

const CONTEXT: StudioContext = {
  mode: "chunks",
  text: PASSAGES.map(
    (p) =>
      `<passage-${BOUNDARY}>[${p.n}] ${p.sourceTitle}\n${p.passage}\n</passage-${BOUNDARY}>`,
  ).join("\n\n"),
  passages: PASSAGES,
  boundary: BOUNDARY,
  sourceCount: 2,
  omitted: 0,
};

const option = (text: string, explanation = `Because of ${text}.`) => ({
  text,
  explanation,
});

const question = (n: number, overrides: Partial<RawQuiz["questions"][number]> = {}) => ({
  question: `Question ${n}?`,
  hint: `Hint ${n}`,
  answer: option(`Right ${n}`),
  distractors: [option(`Wrong ${n}a`), option(`Wrong ${n}b`), option(`Wrong ${n}c`)],
  sources: [1],
  ...overrides,
});

const finish = (raw: RawQuiz, overrides: { count?: number; seed?: string } = {}) =>
  finishQuiz(raw, {
    count: overrides.count ?? 10,
    language: "en",
    passages: PASSAGES,
    seed: overrides.seed ?? "seed",
  });

describe("finishQuiz", () => {
  test("four options, one correct, each with its explanation; citations resolved", () => {
    const quiz = finish({
      title: "Rents",
      questions: [question(1, { sources: [2, 7] })],
    });
    expect(quiz).not.toBeNull();
    expect(quizContent.parse(quiz)).toEqual(quiz!);
    const [first] = quiz!.questions;
    expect(first!.options).toHaveLength(4);
    expect(first!.options.filter((o) => o.correct)).toEqual([
      { text: "Right 1", explanation: "Because of Right 1.", correct: true },
    ]);
    expect(first!.options.map((o) => o.text).toSorted()).toEqual([
      "Right 1",
      "Wrong 1a",
      "Wrong 1b",
      "Wrong 1c",
    ]);
    expect(first!.hint).toBe("Hint 1");
    // 7 isn't a passage of the context.
    expect(first!.citations).toEqual([2]);
    expect(quiz!.citations).toEqual([passage(2)]);
    expect(quiz!.title).toBe("Rents");
  });

  test("the answer isn't always first: shuffled, the same for the same seed", () => {
    const raw = {
      title: "T",
      questions: Array.from({ length: 15 }, (_, i) => question(i)),
    };
    const positions = (seed: string) =>
      finish(raw, { count: 15, seed })!.questions.map((q) =>
        q.options.findIndex((o) => o.correct),
      );
    const first = positions("output-1");
    expect(new Set(first).size).toBeGreaterThan(1);
    expect(first.filter((position) => position === 0).length).toBeLessThan(15);
    expect(positions("output-1")).toEqual(first);
    expect(positions("output-2")).not.toEqual(first);
  });

  test("questions without three distinct wrong options, an answer or new wording go", () => {
    const quiz = finish({
      title: "T",
      questions: [
        question(1),
        // A repeat of question 1, in other case and punctuation.
        question(2, { question: "QUESTION 1" }),
        // Two of the wrong options are the same; one repeats the answer.
        question(3, {
          distractors: [option("Wrong"), option("wrong."), option("Right 3"), option("")],
        }),
        question(4, { answer: option("  ") }),
        question(5, { question: "[1]" }),
        // Four wrong options: the first three distinct ones are kept.
        question(6, {
          distractors: [option("A"), option("a"), option("B"), option("C"), option("D")],
        }),
      ],
    });
    expect(quiz!.questions.map((q) => q.question)).toEqual([
      "Question 1?",
      "Question 6?",
    ]);
    const sixth = quiz!.questions[1]!.options.map((o) => o.text).toSorted();
    expect(sixth).toEqual(["A", "B", "C", "Right 6"]);
  });

  test("texts cleaned: markers out, options plain, capped; at most `count`", () => {
    const quiz = finish(
      {
        title: "**Rents** [1]",
        questions: [
          question(1, {
            question: "Why did *rents* rise [1]?",
            answer: option("**Demand** [2]", "Demand grew [1]."),
          }),
          question(2),
          question(3),
        ],
      },
      { count: 2 },
    );
    expect(quiz!.title).toBe("Rents");
    expect(quiz!.questions).toHaveLength(2);
    const first = quiz!.questions[0]!;
    expect(first.question).toBe("Why did *rents* rise?");
    expect(first.options.find((o) => o.correct)).toEqual({
      text: "Demand",
      explanation: "Demand grew.",
      correct: true,
    });
  });

  test("nothing usable: null; no title: the language's", () => {
    expect(finish({ title: "T", questions: [] })).toBeNull();
    expect(
      finish({ title: "T", questions: [question(1, { distractors: [] })] }),
    ).toBeNull();
    const untitled = finishQuiz(
      { title: " ", questions: [question(1)] },
      { count: 5, language: "de", passages: PASSAGES, seed: "s" },
    );
    expect(untitled!.title).toBe("Quiz");
  });

  test("a malformed answer (missing fields) doesn't throw", () => {
    const broken = {
      title: "T",
      questions: [
        { question: "Q?" },
        { ...question(2), distractors: "no" },
        question(3, { sources: "1" as never }),
      ],
    } as unknown as RawQuiz;
    const quiz = finish(broken);
    expect(quiz!.questions.map((q) => q.question)).toEqual(["Question 3?"]);
    expect(quiz!.questions[0]!.citations).toEqual([]);
  });
});

test("quizInstructions: the number, difficulty, language, tags and focus", () => {
  const text = quizInstructions({
    count: 15,
    difficulty: "hard",
    language: "de",
    context: { boundary: BOUNDARY, mode: "summaries" },
    focus: true,
  });
  expect(text).toContain("Write 15 questions");
  expect(text).toContain("Difficulty: hard:");
  expect(text).toContain("in German");
  expect(text).toContain(`<passage-${BOUNDARY}>`);
  expect(text).toContain(`<focus-${BOUNDARY}>`);
  expect(text).toContain("each passage is one source's summary");
  const plain = quizInstructions({
    count: 5,
    difficulty: "easy",
    language: "en",
    context: { boundary: BOUNDARY, mode: "chunks" },
    focus: false,
  });
  expect(plain).not.toContain("focus");
  expect(plain).toContain("in English");
});

describe("generateQuiz", () => {
  const signal = new AbortController().signal;

  test("the call: the generate model, the amount's count, the focus in the prompt", async () => {
    const calls: Parameters<StudyGenerate>[0][] = [];
    const generate = (async (call) => {
      calls.push(call);
      return { title: "T", questions: [question(1)] };
    }) as StudyGenerate;
    const options = quizOptions.parse({ amount: "fewer", customize: "For kids" });
    await generateQuiz({ context: CONTEXT, options, seed: "s", signal }, { generate });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ model: "generate" });
    expect(calls[0]!.instructions).toContain("Write 5 questions");
    expect(calls[0]!.prompt).toContain(`<focus-${BOUNDARY}>\n\nFor kids\n\n</focus-`);
    expect(calls[0]!.prompt).toContain("Write the quiz now: 5 questions.");
  });

  test("with the mock model: a usable quiz (distinct options, one correct, a source)", async () => {
    const ai = createAi(mockModels());
    const quiz = await generateQuiz(
      { context: CONTEXT, options: quizOptions.parse({}), seed: "s", signal },
      { generate: ai.generateObject },
    );
    expect(quizContent.parse(quiz)).toEqual(quiz);
    expect(quiz.questions.length).toBeGreaterThan(1);
    for (const q of quiz.questions) {
      expect(new Set(q.options.map((o) => normalized(o.text))).size).toBe(4);
      expect(q.options.filter((o) => o.correct)).toHaveLength(1);
      expect(q.citations).toEqual([1]);
    }
    expect(quiz.citations).toEqual([passage(1)]);
  });

  test("no usable question twice: the job's retryable error", async () => {
    const generate = (async () => ({ title: "T", questions: [] })) as StudyGenerate;
    const error = await generateQuiz(
      { context: CONTEXT, options: quizOptions.parse({}), seed: "s", signal },
      { generate },
    ).catch((caught) => caught);
    expect(error).toMatchObject({ message: MESSAGES.busy, retryable: true });
  });
});

async function withChunks() {
  const { user, notebook, source } = await setup();
  const embedding = Array.from({ length: schema.EMBEDDING_DIMENSIONS }, () => 0);
  embedding[0] = 1;
  await getDb()
    .insert(schema.chunk)
    .values(
      ["Rents rose by 12% in 2025.", "Parking goes by seniority."].map(
        (text, position) => ({
          notebookId: notebook.id,
          sourceId: source.id,
          position,
          text,
          embedding,
          startOffset: position * 100,
          endOffset: position * 100 + text.length,
        }),
      ),
    );
  return { user, notebook, source };
}

// The jobs end to end with the mock model: a real output row, its source's chunks, the
// runner.
describe("the quiz and flashcards jobs", () => {
  const ai = createAi(mockModels());

  async function run(type: "quiz" | "flashcards") {
    const { user, notebook, source } = await withChunks();
    const output = await createStudioOutput(user.id, notebook.id, { type, options: {} });
    const runner =
      type === "quiz"
        ? quizRun({ generate: ai.generateObject })
        : flashcardsRun({ generate: ai.generateObject });
    const definition = defineStudioJob(type, runner);
    const job = await claimOutputJob(output.id);
    const result = await runJob(job, {
      registry: createRegistry([definition]),
      signal: new AbortController().signal,
      onError: () => {},
      abortGraceMs: 500,
    });
    return { result, row: await outputRow(output.id), source };
  }

  test("a quiz: ready, with valid content, the model's title, its sources", async () => {
    const { result, row, source } = await run("quiz");
    expect(result).toBe("done");
    expect(row).toMatchObject({ status: "ready", title: "Mock title", error: null });
    expect(row!.sourceIds).toEqual([source.id]);
    const content = quizContent.parse(row!.content);
    expect(content.citations).toEqual([
      expect.objectContaining({
        n: 1,
        sourceId: source.id,
        sourceTitle: "Ready",
        passage: "Rents rose by 12% in 2025.",
      }),
    ]);
    // Seeded with the output's ID: the order is fixed, but not "answer first" throughout.
    expect(content.questions.length).toBe(3);
  });

  test("flashcards: ready, with valid content, distinct fronts", async () => {
    const { result, row } = await run("flashcards");
    expect(result).toBe("done");
    expect(row).toMatchObject({ status: "ready", title: "Mock title" });
    const content = flashcardsContent.parse(row!.content);
    expect(content.cards.map((card) => card.front)).toEqual([
      "Mock front 1",
      "Mock front 2",
      "Mock front 3",
    ]);
    expect(content.cards[0]!.back).toBe("Mock back 1");
    expect(content.cards[0]!.citations).toEqual([1]);
  });
});
