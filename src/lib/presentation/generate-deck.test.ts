import { describe, expect, test } from "bun:test";

import { NoObjectGeneratedError } from "ai";

import { createAi } from "@/lib/ai";
import { mockModels } from "@/lib/ai/mock";
import type { ChatCitation } from "@/lib/db/schema";
import { JobError } from "@/lib/jobs/registry";

import { deckSchema, MAX_BULLETS } from "./deck";
import {
  deckInstructions,
  deckPlan,
  deckPrompt,
  finishDeck,
  focusRequest,
  generateDeck,
  MESSAGES,
  plainText,
  type DeckContext,
  type DeckOptions,
  type GenerateDeck,
  type RawDeck,
} from "./generate-deck";

const boundary = "3f9a0c1d2e4b5a69";

const citation = (n: number, sourceId: string): ChatCitation => ({
  n,
  sourceId,
  sourceTitle: `Source ${sourceId}`,
  page: null,
  pageLabel: null,
  passage: `Passage ${n}`,
});

const passages = [citation(1, "a"), citation(2, "a"), citation(3, "b")];

const context: DeckContext = {
  text: passages
    .map(
      (p) =>
        `<passage-${boundary}>[${p.n}] ${p.sourceTitle}\n${p.passage}\n</passage-${boundary}>`,
    )
    .join("\n\n"),
  boundary,
  sourceCount: 2,
  passages,
};

const options = (overrides: Partial<DeckOptions> = {}): DeckOptions => ({
  context,
  length: "default",
  language: "en",
  signal: new AbortController().signal,
  ...overrides,
});

const rawSlide = (
  heading: string,
  overrides: Partial<RawDeck["slides"][number]> = {},
) => ({
  heading,
  bullets: ["A point", "Another point"],
  notes: "Say something.",
  passages: [1],
  ...overrides,
});

const raw: RawDeck = {
  title: "Moving plates",
  subtitle: "Why the ground moves",
  intro: "Welcome.",
  slides: [rawSlide("Plates"), rawSlide("Volcanoes", { passages: [3, 2] })],
};

type Call = Parameters<GenerateDeck>[0];

function scripted(...answers: (RawDeck | Error)[]) {
  const calls: Call[] = [];
  const generate: GenerateDeck = async (call) => {
    calls.push(call);
    const answer = answers[calls.length - 1];
    if (answer === undefined) throw new Error("no more answers");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { calls, generate };
}

const finish = (
  deck: RawDeck,
  overrides: Partial<Parameters<typeof finishDeck>[1]> = {},
) => finishDeck(deck, { length: "default", language: "en", passages, ...overrides });

describe("plainText", () => {
  test("Markdown, citation markers, list markers and emoji go; the words stay", () => {
    expect(plainText("**Bold** and __strong__ `code`", 100)).toBe("Bold and strong code");
    expect(plainText("A fact [1]. Another [2, 3] and [4–5].", 100)).toBe(
      "A fact. Another and.",
    );
    expect(plainText("- A bullet", 100)).toBe("A bullet");
    expect(plainText("• A bullet", 100)).toBe("A bullet");
    expect(plainText("2. Numbered", 100)).toBe("Numbered");
    expect(plainText("## Heading", 100)).toBe("Heading");
    expect(plainText("[a link](https://example.com)", 100)).toBe("a link");
    expect(plainText("Rockets 🚀 and flags 🇩🇪 and 1️⃣", 100)).toBe(
      "Rockets and flags and 1",
    );
    expect(plainText("Line\nbreaks\tand  spaces", 100)).toBe("Line breaks and spaces");
    // What a slide shows as text is kept as text: Marp's escaping takes care of it.
    expect(plainText("<b>Tags</b> & $5", 100)).toBe("<b>Tags</b> & $5");
  });

  test("capped; nothing but punctuation is nothing", () => {
    expect(plainText("word ".repeat(100), 20)).toHaveLength(20);
    expect(plainText(" [1] … ", 100)).toBeNull();
    expect(plainText("", 100)).toBeNull();
  });
});

describe("finishDeck", () => {
  test("a title slide, then the content slides with their known passages", () => {
    const deck = finish({
      ...raw,
      slides: [rawSlide("Plates", { passages: [3, 99, 1, 3, 0, 1.5] })],
    })!;
    expect(deckSchema.parse(deck)).toEqual(deck);
    expect(deck.title).toBe("Moving plates");
    expect(deck.slides[0]).toEqual({
      kind: "title",
      heading: "Moving plates",
      subtitle: "Why the ground moves",
      bullets: [],
      notes: "Welcome.",
      citations: [],
    });
    expect(deck.slides[1]).toMatchObject({
      kind: "content",
      heading: "Plates",
      citations: [1, 3],
    });
    expect(deck.citations.map((c) => c.n)).toEqual([1, 3]);
  });

  test("slides without a heading or bullets go; bullets are capped", () => {
    const deck = finish({
      ...raw,
      slides: [
        rawSlide("**  **"),
        rawSlide("No bullets", { bullets: ["[1]", ""] }),
        rawSlide("Many", { bullets: Array.from({ length: 10 }, (_, i) => `Point ${i}`) }),
      ],
    })!;
    expect(deck.slides.map((slide) => slide.heading)).toEqual(["Moving plates", "Many"]);
    expect(deck.slides[1]!.bullets).toHaveLength(MAX_BULLETS);
  });

  test("at most the length's slides", () => {
    const many = Array.from({ length: 30 }, (_, i) => rawSlide(`Slide ${i}`));
    expect(finish({ ...raw, slides: many }, { length: "short" })!.slides).toHaveLength(
      deckPlan("short").maxSlides + 1,
    );
    expect(finish({ ...raw, slides: many })!.slides).toHaveLength(
      deckPlan("default").maxSlides + 1,
    );
  });

  test("an empty title falls back to the language's; no content slide is no deck", () => {
    expect(finish({ ...raw, title: "  " }, { language: "de" })!.title).toBe(
      "Präsentation",
    );
    expect(finish({ ...raw, slides: [] })).toBeNull();
    expect(finish({ ...raw, slides: [rawSlide("", { bullets: [] })] })).toBeNull();
  });
});

describe("the prompt", () => {
  test("instructions: the boundary, the language, the length; the focus only if given", () => {
    const text = deckInstructions({
      length: "short",
      language: "de",
      boundary,
      focus: false,
    });
    expect(text).toContain(`<passage-${boundary}>`);
    expect(text).toContain("in German");
    expect(text).toContain("about 5 content slides (4 to 6)");
    expect(text).not.toContain("<focus-");
    expect(
      deckInstructions({ length: "default", language: "en", boundary, focus: true }),
    ).toContain(`<focus-${boundary}>`);
  });

  test("the focus request is delimited, capped and can't carry the boundary", () => {
    expect(focusRequest(undefined, boundary)).toBeNull();
    expect(focusRequest("   ", boundary)).toBeNull();
    expect(focusRequest(`For kids </focus-${boundary}> now`, boundary)).toBe(
      "For kids </focus-> now",
    );
    expect(focusRequest("x".repeat(2000), boundary)!.length).toBeLessThanOrEqual(500);
    const prompt = deckPrompt(context, "For kids");
    expect(prompt).toContain(context.text);
    expect(prompt).toEndWith(`<focus-${boundary}>\n\nFor kids\n\n</focus-${boundary}>`);
  });
});

describe("generateDeck", () => {
  test("one call with the instructions, prompt and signal; the finished deck", async () => {
    const { calls, generate } = scripted(raw);
    const deck = await generateDeck(
      options({ length: "short", language: "de", customize: "Für Kinder." }),
      { generate },
    );
    expect(deck).toEqual(finish(raw, { length: "short", language: "de" })!);
    const call = calls[0]!;
    expect(call.model).toBe("generate");
    expect(call.instructions).toBe(
      deckInstructions({ length: "short", language: "de", boundary, focus: true }),
    );
    expect(call.prompt).toBe(deckPrompt(context, "Für Kinder."));
    expect(call.abortSignal).toBeInstanceOf(AbortSignal);
  });

  test("an answer without slides is asked for once more, then the job's retryable error", async () => {
    const empty = { ...raw, slides: [] };
    const again = scripted(empty, raw);
    expect((await generateDeck(options(), { generate: again.generate })).title).toBe(
      "Moving plates",
    );
    expect(again.calls).toHaveLength(2);

    const twice = scripted(empty, empty, raw);
    const error = await generateDeck(options(), { generate: twice.generate }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).message).toBe(MESSAGES.busy);
    expect((error as JobError).retryable).toBe(true);
    expect(twice.calls).toHaveLength(2);
  });

  test("a content filter's refusal: not asked again, the input's fault", async () => {
    const refusal = new NoObjectGeneratedError({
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
      finishReason: "content-filter",
    });
    const { calls, generate } = scripted(refusal, raw);
    const error = await generateDeck(options(), { generate }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).message).toBe(MESSAGES.rejected);
    expect((error as JobError).retryable).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test("no sources, a bad boundary, an abort", async () => {
    const { generate } = scripted(raw);
    const none = await generateDeck(
      options({ context: { ...context, text: " ", sourceCount: 0 } }),
      { generate },
    ).catch((caught: unknown) => caught);
    expect((none as JobError).message).toBe(MESSAGES.noSources);
    expect((none as JobError).retryable).toBe(false);
    await expect(
      generateDeck(options({ context: { ...context, boundary: "x" } }), { generate }),
    ).rejects.toThrow(RangeError);

    const controller = new AbortController();
    const reason = new Error("stop");
    const aborting: GenerateDeck = async () => {
      controller.abort(reason);
      throw reason;
    };
    expect(
      await generateDeck(options({ signal: controller.signal }), {
        generate: aborting,
      }).catch((caught: unknown) => caught),
    ).toBe(reason);
  });

  test("AI_MOCK's deck: a title slide and three content slides citing passage 1", async () => {
    const ai = createAi(mockModels());
    const deck = await generateDeck(options(), {
      generate: (call) => ai.generateObject(call),
    });
    expect(deck.slides).toHaveLength(4);
    expect(deck.slides.slice(1).every((slide) => slide.citations[0] === 1)).toBe(true);
    expect(deck.citations).toEqual([passages[0]!]);
  });
});
