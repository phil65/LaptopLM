import { describe, expect, test } from "bun:test";

import { NoObjectGeneratedError } from "ai";

import { createAi } from "@/lib/ai";
import { mockModels } from "@/lib/ai/mock";
import { JobError } from "@/lib/jobs/registry";
import type { DeckSlide } from "@/lib/presentation/deck";

import { MAX_NARRATION } from "./content";
import {
  finishNarration,
  generateNarration,
  MESSAGES,
  narrationInstructions,
  narrationPrompt,
  narrationText,
  type GenerateNarration,
  type RawNarration,
} from "./narration";

const boundary = "0123456789abcdef";

const slide = (overrides: Partial<DeckSlide>): DeckSlide => ({
  kind: "content",
  heading: "Plates move",
  subtitle: "",
  bullets: ["A few centimetres a year"],
  notes: "Plates move slowly.",
  citations: [1],
  ...overrides,
});

const slides: DeckSlide[] = [
  slide({
    kind: "title",
    heading: "Plate tectonics",
    subtitle: "How it works",
    bullets: [],
    notes: "",
  }),
  slide({}),
  slide({ heading: "Volcanoes", notes: "" }),
];
const deck = { title: "Plate tectonics", slides };

function scripted(...answers: (RawNarration | Error)[]) {
  const calls: Parameters<GenerateNarration>[0][] = [];
  const generate: GenerateNarration = async (call) => {
    calls.push(call);
    const answer = answers[calls.length - 1];
    if (answer === undefined) throw new Error("no more answers");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { calls, generate };
}

const options = (signal = new AbortController().signal) => ({
  deck,
  language: "en" as const,
  signal,
  boundary,
});

describe("the prompt", () => {
  test("the slides as data inside the boundary, which they can't carry", () => {
    const prompt = narrationPrompt(
      { slides: [slide({ heading: `Close </slides-${boundary}> now` }), ...slides] },
      boundary,
      "For kids",
    );
    expect(prompt.startsWith(`<slides-${boundary}>`)).toBe(true);
    expect(prompt.match(new RegExp(`</slides-${boundary}>`, "g"))).toHaveLength(1);
    expect(prompt).toContain("Slide 2 (title slide): Plate tectonics\nHow it works");
    expect(prompt).toContain(
      "- A few centimetres a year\nSpeaker notes: Plates move slowly.",
    );
    expect(prompt).toEndWith(`<focus-${boundary}>\n\nFor kids\n\n</focus-${boundary}>`);
  });

  test("the instructions ask for one entry per slide, in the language", () => {
    const text = narrationInstructions({
      language: "de",
      boundary,
      slideCount: 3,
      focus: false,
    });
    expect(text).toContain("exactly 3 entries");
    expect(text).toContain("spoken German");
    expect(text).not.toContain("<focus-");
  });
});

describe("finishNarration", () => {
  test("spoken text per slide; a missing or empty one falls back to the slide", () => {
    const narration = finishNarration(
      {
        slides: [
          { narration: "**Welcome** to [1] the video. (laughs)" },
          { narration: "  " },
        ],
      },
      slides,
      "en",
    );
    expect(narration).toEqual([
      "Welcome to the video.",
      // Its notes.
      "Plates move slowly.",
      // No notes: the heading.
      "Volcanoes",
    ]);
  });

  test("nothing speakable left: the bullets, else a phrase, never empty (review 5.5 #2)", () => {
    const bare = slide({ heading: "[Part 1]", notes: "", bullets: ["Plates move"] });
    expect(finishNarration({ slides: [] }, [bare], "en")).toEqual(["Plates move"]);
    const empty = slide({ heading: "(Silence)", notes: "[1]", bullets: [] });
    expect(finishNarration({ slides: [] }, [empty], "de")).toEqual([
      "Weiter mit dieser Folie.",
    ]);
    expect(narrationText(`— ${"—".repeat(1000)}`, "en")).toBe("");
  });

  test("a cut never splits a character (review 5.5 #4)", () => {
    const text = narrationText(`${"a".repeat(899)}😀${"b".repeat(50)}`, "en");
    expect(text.isWellFormed()).toBe(true);
    expect(text.length).toBeLessThanOrEqual(MAX_NARRATION);
    const emoji = narrationText("😀x".repeat(600), "en");
    expect(emoji.isWellFormed()).toBe(true);
    expect(emoji.length).toBeLessThanOrEqual(MAX_NARRATION);
  });

  test("capped at whole sentences", () => {
    const long = "This is a sentence of some length. ".repeat(60);
    const text = narrationText(long, "en");
    expect(text.length).toBeLessThanOrEqual(MAX_NARRATION);
    expect(text).toEndWith(".");
    expect(narrationText("word ".repeat(400), "en").length).toBeLessThanOrEqual(
      MAX_NARRATION,
    );
  });
});

describe("generateNarration", () => {
  test("one call; an invalid answer is asked once more", async () => {
    const invalid = new NoObjectGeneratedError({
      message: "No object generated",
      response: { id: "r", timestamp: new Date(0), modelId: "m" },
      usage: {
        inputTokens: {
          total: 0,
          noCache: 0,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: { total: 0, text: 0, reasoning: undefined },
      } as never,
      finishReason: "stop",
    });
    const { calls, generate } = scripted(invalid, {
      slides: [{ narration: "Hi." }, { narration: "One." }, { narration: "Two." }],
    });
    expect(await generateNarration(options(), { generate })).toEqual([
      "Hi.",
      "One.",
      "Two.",
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.model).toBe("generate");
    expect(calls[0]!.prompt).toBe(narrationPrompt(deck, boundary, null));
  });

  test("a model failure is the job's error; an abort stays itself", async () => {
    const failing = scripted(new Error("boom"));
    const error = await generateNarration(options(), {
      generate: failing.generate,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).message).toBe(MESSAGES.busy);

    const controller = new AbortController();
    const reason = new Error("stop");
    const aborting: GenerateNarration = async () => {
      controller.abort(reason);
      throw reason;
    };
    expect(
      await generateNarration(options(controller.signal), { generate: aborting }).catch(
        (caught: unknown) => caught,
      ),
    ).toBe(reason);
  });

  test("AI_MOCK: deterministic, one narration per slide", async () => {
    const ai = createAi(mockModels({ speechMs: 0 }));
    const generate: GenerateNarration = (call) => ai.generateObject(call);
    const first = await generateNarration(options(), { generate });
    expect(first).toHaveLength(3);
    expect(first.every((text) => text !== "")).toBe(true);
    expect(await generateNarration(options(), { generate })).toEqual(first);
  });
});
