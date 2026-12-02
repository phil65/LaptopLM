import { describe, expect, test } from "bun:test";

import { APICallError, NoObjectGeneratedError } from "ai";
import { z } from "zod";

import type { ChatCitation } from "@/lib/db/schema";
import { JobError } from "@/lib/jobs/registry";

import { quizOptions } from "./options";
import {
  citationsOf,
  citedNumbers,
  focusRequest,
  generateStudy,
  linklessText,
  plainText,
  seededRandom,
  shuffled,
  studyOptions,
  studyPrompt,
  studySourceIds,
  studyText,
  type StudyCall,
  type StudyGenerate,
} from "./study";

const BOUNDARY = "0123456789abcdef";

const passage = (n: number, sourceId = `source-${n}`): ChatCitation => ({
  n,
  sourceId,
  sourceTitle: `Source ${n}`,
  page: n,
  pageLabel: null,
  passage: `Passage ${n}.`,
});
const PASSAGES = new Map([1, 2, 3, 4].map((n) => [n, passage(n)]));

function sequence(seed: string): number[] {
  const random = seededRandom(seed);
  return Array.from({ length: 8 }, () => random());
}

describe("seededRandom and shuffled", () => {
  test("the same seed gives the same sequence, another seed another", () => {
    expect(sequence("a")).toEqual(sequence("a"));
    expect(sequence("a")).not.toEqual(sequence("b"));
    for (const value of sequence("c")) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  test("a permutation, deterministic, and every position reached", () => {
    const items = ["a", "b", "c", "d"];
    const random = seededRandom("output-id");
    const firsts = new Set<string>();
    for (let round = 0; round < 40; round++) {
      const result = shuffled(items, random);
      expect(result.toSorted()).toEqual(items);
      firsts.add(result[0]!);
    }
    // 40 shuffles: each item came first at least once.
    expect(firsts.size).toBe(4);
    expect(items).toEqual(["a", "b", "c", "d"]);
    expect(shuffled(items, seededRandom("x"))).toEqual(
      shuffled(items, seededRandom("x")),
    );
  });
});

describe("texts", () => {
  test("studyText: one paragraph, capped, no citation markers", () => {
    expect(studyText("Rents **rose** [1].\n\nThen fell [2, 3][4].", 100)).toBe(
      "Rents **rose**. Then fell.",
    );
    expect(studyText("x".repeat(50), 10)).toBe(`${"x".repeat(9)}…`);
    expect(studyText(undefined, 10)).toBe("");
    expect(studyText("  [1] ", 10)).toBe("");
  });

  test("plainText: also without emphasis and code marks", () => {
    expect(plainText("**Paris** is _the_ `capital` [1]", 100)).toBe(
      "Paris is the capital",
    );
    // Snake case and arithmetic stay.
    expect(plainText("snake_case_name and 2 * 3 * 4", 100)).toBe(
      "snake_case_name and 2 * 3 * 4",
    );
    expect(plainText(42, 10)).toBe("");
  });

  test("focusRequest: the boundary removed, empty is none", () => {
    expect(focusRequest(`For ${BOUNDARY}kids`, BOUNDARY)).toBe("For kids");
    expect(focusRequest("", BOUNDARY)).toBeNull();
    expect(focusRequest(BOUNDARY.toUpperCase(), BOUNDARY)).toBeNull();
  });

  test("studyPrompt: the passages, the delimited focus, the ask", () => {
    const context = { text: "PASSAGES", boundary: BOUNDARY, sourceCount: 1 };
    expect(studyPrompt(context, null, "Go.")).toBe(
      "The passages, from 1 source:\n\nPASSAGES\n\nGo.",
    );
    expect(studyPrompt({ ...context, sourceCount: 2 }, "kids", "Go.")).toBe(
      `The passages, from 2 sources:\n\nPASSAGES\n\n<focus-${BOUNDARY}>\n\nkids\n\n</focus-${BOUNDARY}>\n\nGo.`,
    );
  });
});

describe("citations", () => {
  test("citedNumbers: only the context's numbers, each once, at most three", () => {
    expect(citedNumbers([2, 9, 2, "1", 1.5, null, 0, 3, 4, 1], PASSAGES)).toEqual([
      2, 3, 4,
    ]);
    expect(citedNumbers("1", PASSAGES)).toEqual([]);
    expect(citedNumbers(undefined, PASSAGES)).toEqual([]);
  });

  test("citationsOf: the cited passages once each, by number", () => {
    const items = [{ citations: [3, 1] }, { citations: [] }, { citations: [1] }];
    expect(citationsOf(items, PASSAGES)).toEqual([passage(1), passage(3)]);
  });

  test("studySourceIds: the context's sources in their order", () => {
    const passages = [passage(1, "b"), passage(2, "a"), passage(3, "b")];
    expect(studySourceIds({ passages })).toEqual(["b", "a"]);
  });
});

test("studyOptions: the stored options with defaults; broken ones fail for good", () => {
  expect(studyOptions(quizOptions, {})).toEqual({
    amount: "standard",
    difficulty: "medium",
    language: "en",
    customize: "",
  });
  const error = (() => {
    try {
      return studyOptions(quizOptions, { amount: "all" });
    } catch (caught) {
      return caught;
    }
  })();
  expect(error).toBeInstanceOf(JobError);
  expect((error as JobError).retryable).toBe(false);
});

const noObject = (finishReason: "stop" | "content-filter" = "stop") =>
  new NoObjectGeneratedError({
    message: "No object generated",
    response: { id: "r", timestamp: new Date(0), modelId: "m" },
    usage: {
      inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 0, text: 0, reasoning: undefined },
    } as never,
    finishReason,
  });

describe("generateStudy", () => {
  const schema = z.object({ items: z.array(z.string()) });
  type Raw = z.infer<typeof schema>;

  function scripted(...answers: (Raw | Error)[]) {
    let calls = 0;
    const generate = (async () => {
      const answer = answers[calls++];
      if (answer === undefined) throw new Error("no more answers");
      if (answer instanceof Error) throw answer;
      return answer;
    }) as StudyGenerate;
    return { generate, calls: () => calls };
  }

  const call = (
    generate: StudyGenerate,
    overrides: Partial<StudyCall<Raw, string[]>> = {},
  ): StudyCall<Raw, string[]> => ({
    what: "test",
    context: { text: "PASSAGES", boundary: BOUNDARY, sourceCount: 1 },
    instructions: "I",
    prompt: "P",
    schema,
    finish: (raw) => (raw.items.length > 0 ? raw.items : null),
    messages: { busy: "busy", rejected: "rejected", noSources: "none" },
    signal: new AbortController().signal,
    generate,
    ...overrides,
  });

  test("an invalid or unusable answer is asked for once more", async () => {
    const invalid = scripted(noObject(), { items: ["a"] });
    expect(await generateStudy(call(invalid.generate))).toEqual(["a"]);
    expect(invalid.calls()).toBe(2);

    const empty = scripted({ items: [] }, { items: ["b"] });
    expect(await generateStudy(call(empty.generate))).toEqual(["b"]);
  });

  test("unusable twice: the job's retryable error", async () => {
    const { generate, calls } = scripted({ items: [] }, { items: [] }, { items: ["c"] });
    const error = await generateStudy(call(generate)).catch((caught) => caught);
    expect(error).toBeInstanceOf(JobError);
    expect(error).toMatchObject({ message: "busy", retryable: true });
    expect(calls()).toBe(2);
  });

  test("a content filter's refusal: not asked again, not retried", async () => {
    const { generate, calls } = scripted(noObject("content-filter"), { items: ["a"] });
    const error = await generateStudy(call(generate)).catch((caught) => caught);
    expect(error).toMatchObject({ message: "rejected", retryable: false });
    expect(calls()).toBe(1);
  });

  test("a request refused for its input: the job's final error", async () => {
    const refused = new APICallError({
      message: "Bad request",
      url: "https://example.invalid",
      requestBodyValues: {},
      statusCode: 400,
    });
    const { generate } = scripted(refused);
    const error = await generateStudy(call(generate)).catch((caught) => caught);
    expect(error).toMatchObject({ message: "rejected", retryable: false });
  });

  test("no sources, or a malformed boundary: no call", async () => {
    const { generate, calls } = scripted({ items: ["a"] });
    const empty = { text: " ", boundary: BOUNDARY, sourceCount: 0 };
    const error = await generateStudy(call(generate, { context: empty })).catch(
      (caught) => caught,
    );
    expect(error).toMatchObject({ message: "none", retryable: false });
    const bad = { text: "P", boundary: "nope", sourceCount: 1 };
    expect(generateStudy(call(generate, { context: bad }))).rejects.toThrow(RangeError);
    expect(calls()).toBe(0);
  });

  test("an abort goes up as it is", async () => {
    const controller = new AbortController();
    const reason = new Error("stopped");
    const generate = (async () => {
      controller.abort(reason);
      throw reason;
    }) as StudyGenerate;
    const error = await generateStudy(
      call(generate, { signal: controller.signal }),
    ).catch((caught) => caught);
    expect(error).toBe(reason);
  });
});

describe("linklessText", () => {
  // Built, so the linter doesn't take the test's text for a script URL.
  const script = ["java", "script:"].join("");

  test("a Markdown link to an address keeps its text, the address goes", () => {
    expect(
      linklessText("See [Plate](https://en.wikipedia.org/wiki/Plate_(geology)).", 200),
    ).toBe("See Plate .");
    expect(linklessText(`[x](${script}alert(1)) now`, 200)).toBe("x now");
    expect(linklessText("[docs](/help#top) and [w](www.example.org)", 200)).toBe(
      "docs and w",
    );
  });

  test("nothing glues onto a link's text to hide it (review 5.8 #1)", () => {
    for (const text of [
      "[1](()https://evil.example/claim)",
      "[click](()www.evil.example)",
      `[x](()${script}alert(1))`,
    ]) {
      const clean = linklessText(text, 200);
      expect(clean).not.toMatch(/https?:|www\.|javascript:/i);
    }
  });

  test("a parenthesis after brackets is no link; a linked marker goes (review 5.8 #2)", () => {
    // The marker goes with the space before it, as plainText has always done.
    expect(linklessText("40% [2](2025)", 200)).toBe("40%(2025)");
    expect(linklessText("10 cm/yr [1](est.)", 200)).toBe("10 cm/yr(est.)");
    expect(linklessText("[Na+](aq)", 200)).toBe("[Na+](aq)");
    expect(linklessText("Rents [1](https://example.com) rose", 200)).toBe("Rents rose");
  });
});
