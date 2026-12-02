import { describe, expect, test } from "bun:test";

import { createAi } from "@/lib/ai";
import { mockModels } from "@/lib/ai/mock";
import type { ChatCitation } from "@/lib/db/schema";
import type { StudioContext } from "@/lib/studio/context";

import {
  finishFlashcards,
  flashcardsInstructions,
  generateFlashcards,
  type RawFlashcards,
} from "./flashcards";
import { flashcardsOptions } from "./options";
import { flashcardsContent } from "./study-content";
import type { StudyGenerate } from "./study";

// The flashcards job end to end: quiz.test.ts, next to the quiz's.

const BOUNDARY = "fedcba9876543210";
const PASSAGES: ChatCitation[] = [1, 2].map((n) => ({
  n,
  sourceId: `source-${n}`,
  sourceTitle: `Source ${n}`,
  page: 4,
  pageLabel: "iv",
  passage: `Passage ${n}.`,
}));
const CONTEXT: StudioContext = {
  mode: "chunks",
  text: `<passage-${BOUNDARY}>[1] Source 1\nPassage 1.\n</passage-${BOUNDARY}>`,
  passages: PASSAGES,
  boundary: BOUNDARY,
  sourceCount: 1,
  omitted: 0,
};

const card = (front: string, back = `About ${front}.`, sources: number[] = [1]) => ({
  front,
  back,
  sources,
});

const finish = (raw: RawFlashcards, count = 20) =>
  finishFlashcards(raw, { count, language: "en", passages: PASSAGES });

describe("finishFlashcards", () => {
  test("cards with both sides, plain text, citations resolved", () => {
    const set = finish({
      title: "Plate *tectonics*",
      cards: [
        card("**Subduction** [1]", "One plate sinks under another [2].", [2, 2, 5]),
        card("Rift"),
      ],
    });
    expect(flashcardsContent.parse(set)).toEqual(set!);
    expect(set).toEqual({
      title: "Plate tectonics",
      cards: [
        { front: "Subduction", back: "One plate sinks under another.", citations: [2] },
        { front: "Rift", back: "About Rift.", citations: [1] },
      ],
      citations: [PASSAGES[0]!, PASSAGES[1]!],
    });
  });

  test("a side missing or a front repeated: the card goes; at most `count`", () => {
    const set = finish(
      {
        title: "T",
        cards: [
          card("Rift"),
          card("rift."),
          card("", "Only a back."),
          card("Only a front", " "),
          card("Fault"),
          card("Basalt"),
        ],
      },
      2,
    );
    expect(set!.cards.map((c) => c.front)).toEqual(["Rift", "Fault"]);
  });

  test("nothing usable: null; no title: the language's", () => {
    expect(finish({ title: "T", cards: [] })).toBeNull();
    expect(finish({ title: "T", cards: "none" } as unknown as RawFlashcards)).toBeNull();
    const german = finishFlashcards(
      { title: "", cards: [card("Riss")] },
      { count: 5, language: "de", passages: PASSAGES },
    );
    expect(german!.title).toBe("Karteikarten");
  });
});

test("flashcardsInstructions: the number, difficulty, language, tags", () => {
  const text = flashcardsInstructions({
    count: 30,
    difficulty: "easy",
    language: "en",
    context: { boundary: BOUNDARY, mode: "chunks" },
    focus: false,
  });
  expect(text).toContain("Write 30 cards");
  expect(text).toContain("Difficulty: easy:");
  expect(text).toContain("in English");
  expect(text).toContain(`</passage-${BOUNDARY}>`);
  expect(text).not.toContain("<focus-");
});

describe("generateFlashcards", () => {
  const signal = new AbortController().signal;

  test("the amount's count, the focus delimited", async () => {
    const calls: Parameters<StudyGenerate>[0][] = [];
    const generate = (async (call) => {
      calls.push(call);
      return { title: "T", cards: [card("Rift")] };
    }) as StudyGenerate;
    const options = flashcardsOptions.parse({ amount: "more", customize: "Dates only" });
    const set = await generateFlashcards(
      { context: CONTEXT, options, signal },
      { generate },
    );
    expect(set.cards).toHaveLength(1);
    expect(calls[0]!.instructions).toContain("Write 30 cards");
    expect(calls[0]!.prompt).toContain(`<focus-${BOUNDARY}>\n\nDates only\n\n</focus-`);
  });

  test("with the mock model: distinct cards with a source", async () => {
    const ai = createAi(mockModels());
    const set = await generateFlashcards(
      { context: CONTEXT, options: flashcardsOptions.parse({}), signal },
      { generate: ai.generateObject },
    );
    expect(new Set(set.cards.map((c) => c.front)).size).toBe(set.cards.length);
    expect(set.cards.length).toBeGreaterThan(1);
    expect(set.citations).toEqual([PASSAGES[0]!]);
  });
});
