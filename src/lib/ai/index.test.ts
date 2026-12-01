import { describe, expect, test } from "bun:test";

import { streamText } from "ai";
import { MockEmbeddingModelV4, MockLanguageModelV4 } from "ai/test";
import { z } from "zod";

import { parseEnv, schemas } from "@/lib/env";

import { createAi, createModels, type Models } from "./index";
import { mockEmbedding, mockValue } from "./mock";

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function replying(text: string): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: {
      content: [{ type: "text", text }],
      finishReason: { unified: "stop", raw: undefined },
      usage: USAGE,
      warnings: [],
    },
  });
}

// Google's limit per call; each embedding is a unit vector along the dimension its input
// names (unless `vector` makes it).
function embeddingModel(
  dimensions = 768,
  vector = (value: string): number[] =>
    Array.from({ length: dimensions }, (_, index) => (index === Number(value) ? 1 : 0)),
): MockEmbeddingModelV4 {
  return new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: 100,
    doEmbed: async ({ values }) => ({
      embeddings: values.map((value) => vector(value)),
      warnings: [],
    }),
  });
}

function models(
  overrides: Partial<Models["language"]> = {},
  embedding = embeddingModel(),
) {
  return {
    language: {
      chat: replying("chat"),
      generate: replying("generate"),
      fast: replying("fast"),
      ...overrides,
    },
    embedding,
  } satisfies Models;
}

describe("embeddings", () => {
  test("documents: batches of 100, in order, as RETRIEVAL_DOCUMENT with 768 dimensions", async () => {
    const embedding = embeddingModel();
    const ai = createAi(models({}, embedding));
    const texts = Array.from({ length: 250 }, (_, index) => String(index));

    const vectors = await ai.embedDocuments(texts);

    expect(vectors.map((vector) => vector.indexOf(1))).toEqual(texts.map(Number));
    expect(embedding.doEmbedCalls.map((call) => call.values.length)).toEqual([
      100, 100, 50,
    ]);
    for (const call of embedding.doEmbedCalls) {
      expect(call.providerOptions?.google).toEqual({
        outputDimensionality: 768,
        taskType: "RETRIEVAL_DOCUMENT",
      });
    }
  });

  test("no documents, no call", async () => {
    const embedding = embeddingModel();
    expect(await createAi(models({}, embedding)).embedDocuments([])).toEqual([]);
    expect(embedding.doEmbedCalls).toHaveLength(0);
  });

  test("a query: RETRIEVAL_QUERY", async () => {
    const embedding = embeddingModel();
    const vector = await createAi(models({}, embedding)).embedQuery("7");
    expect(vector).toHaveLength(768);
    expect(vector[7]).toBe(1);
    expect(embedding.doEmbedCalls[0]!.providerOptions?.google).toEqual({
      outputDimensionality: 768,
      taskType: "RETRIEVAL_QUERY",
    });
  });

  test("normalized to length 1, whatever the model returns (M1 review)", async () => {
    // gemini-embedding-001 cut to 768 dimensions answers with a norm of about 0.59
    // (measured); gemini-embedding-2 with 1. Search by inner product or L2 needs 1.
    const scaled = createAi(
      models(
        {},
        embeddingModel(768, (value) =>
          Array.from({ length: 768 }, (_, index) =>
            index === 0 ? 3 * Number(value) : index === 1 ? 4 * Number(value) : 0,
          ),
        ),
      ),
    );
    for (const vector of [
      ...(await scaled.embedDocuments(["1", "0.1"])),
      await scaled.embedQuery("2"),
    ]) {
      expect(vector[0]).toBeCloseTo(0.6, 12);
      expect(vector[1]).toBeCloseTo(0.8, 12);
      expect(Math.hypot(...vector)).toBeCloseTo(1, 12);
    }
  });

  test("a zero or non-finite vector fails here, not as NaN in a search", async () => {
    for (const bad of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
      const ai = createAi(
        models(
          {},
          embeddingModel(768, () => Array.from({ length: 768 }, () => bad)),
        ),
      );
      await expect(ai.embedDocuments(["1"])).rejects.toThrow("can't be normalized");
      await expect(ai.embedQuery("1")).rejects.toThrow("can't be normalized");
    }
  });

  test("another size fails here, not at the insert", async () => {
    const ai = createAi(models({}, embeddingModel(3072)));
    await expect(ai.embedDocuments(["1"])).rejects.toThrow(
      "3072 dimensions, expected 768",
    );
    await expect(ai.embedQuery("1")).rejects.toThrow("3072 dimensions, expected 768");
  });
});

describe("generation", () => {
  test("text from the role's model, with instructions and prompt", async () => {
    const fast = replying("A summary.");
    const ai = createAi(models({ fast }));
    const text = await ai.generateText({
      model: "fast",
      instructions: "Summarize.",
      prompt: "<source>Text</source>",
    });
    expect(text).toBe("A summary.");
    const [call] = fast.doGenerateCalls;
    expect(call!.prompt).toEqual([
      { role: "system", content: "Summarize." },
      { role: "user", content: [{ type: "text", text: "<source>Text</source>" }] },
    ]);
  });

  test("an object, validated against the schema", async () => {
    const generate = replying('{"summary":"S.","topics":["a","b"]}');
    const ai = createAi(models({ generate }));
    const schema = z.object({ summary: z.string(), topics: z.array(z.string()) });

    expect(await ai.generateObject({ model: "generate", prompt: "x", schema })).toEqual({
      summary: "S.",
      topics: ["a", "b"],
    });
    expect(generate.doGenerateCalls[0]!.responseFormat).toMatchObject({ type: "json" });

    const invalid = createAi(models({ generate: replying('{"summary":1}') }));
    await expect(
      invalid.generateObject({ model: "generate", prompt: "x", schema }),
    ).rejects.toThrow();
  });
});

function dot(x: number[], y: number[]): number {
  return x.reduce((sum, value, index) => sum + value * y[index]!, 0);
}

const MOCK_ENV = parseEnv("ai", schemas.ai, { AI_MOCK: "1" });

describe("AI_MOCK", () => {
  test("every model is a mock", () => {
    const mocked = createModels(MOCK_ENV);
    for (const model of [...Object.values(mocked.language), mocked.embedding]) {
      expect(model).toMatchObject({ provider: "mock" });
    }
  });

  test("structured output fits the schema, the same every time", async () => {
    const ai = createAi(createModels(MOCK_ENV));
    // The shape of a source summary (task 1.6): bounds are respected.
    const schema = z.object({
      summary: z.string().min(20),
      topics: z.array(z.string()).min(3).max(6),
      questions: z.array(z.string()).length(3),
      language: z.enum(["en", "de"]),
      note: z.string().nullable(),
    });
    const first = await ai.generateObject({ model: "fast", prompt: "a", schema });
    expect(first).toEqual({
      summary: "Mock summary........",
      topics: ["Mock topics 1", "Mock topics 2", "Mock topics 3"],
      questions: ["Mock questions 1", "Mock questions 2", "Mock questions 3"],
      language: "en",
      note: "Mock note",
    });
    expect(await ai.generateObject({ model: "fast", prompt: "b", schema })).toEqual(
      first,
    );
  });

  test("text, generated or streamed (the chat streams, M2)", async () => {
    const ai = createAi(createModels(MOCK_ENV));
    expect(await ai.generateText({ model: "chat", prompt: "Hi" })).toBe(
      "Mock response from mock-chat.",
    );
    const stream = streamText({ model: ai.models.language.chat, prompt: "Hi" });
    expect(await stream.text).toBe("Mock response from mock-chat.");
  });

  test("embeddings: deterministic, unit length, close for shared words", async () => {
    const ai = createAi(createModels(MOCK_ENV));
    const [a, b, c] = await ai.embedDocuments([
      "Budget 2027 of the city",
      "the city budget",
      "Photosynthesis in plants",
    ]);
    expect(a).toEqual(mockEmbedding("Budget 2027 of the city"));
    expect(Math.hypot(...a!)).toBeCloseTo(1, 10);
    expect(dot(a!, b!)).toBeGreaterThan(dot(a!, c!));
    // No words: still a unit vector, never zero (pgvector's cosine distance would be NaN).
    expect(Math.hypot(...mockEmbedding("  ...  "))).toBeCloseTo(1, 10);
  });

  test("numbers and strings within Zod's bounds", async () => {
    const ai = createAi(createModels(MOCK_ENV));
    const schema = z.object({
      count: z.number().int().positive(),
      share: z.number().gt(0).lt(1),
      above: z.number().gt(5),
      negative: z.number().int().lt(-3),
      capped: z.number().max(-2.5),
      any: z.number(),
      code: z.string().min(3).max(5),
      kind: z.enum(["alpha", "beta"]),
      id: z.uuid(),
    });
    const value = await ai.generateObject({ model: "fast", prompt: "x", schema });
    expect(value).toEqual({
      count: 1,
      share: 0.5,
      above: 6,
      negative: -4,
      capped: -2.5,
      any: 0,
      code: "Mock ",
      kind: "alpha",
      id: "00000000-0000-4000-8000-000000000000",
    });
  });

  test("mockValue covers the schema shapes Output.object sends", () => {
    expect(mockValue({ type: "string", format: "uri" })).toBe("https://example.invalid/");
    expect(mockValue({ type: "integer", minimum: 4 })).toBe(4);
    expect(mockValue({ type: "integer", exclusiveMinimum: 4, maximum: 9 })).toBe(5);
    expect(mockValue({ type: "number", exclusiveMinimum: 4, exclusiveMaximum: 5 })).toBe(
      4.5,
    );
    expect(mockValue({ type: "array", items: { type: "boolean" }, maxItems: 1 })).toEqual(
      [false],
    );
    expect(mockValue({ const: "fixed" })).toBe("fixed");
    expect(mockValue({ type: "string", maxLength: 4 })).toBe("Mock");
  });
});

describe("real models", () => {
  test("the provider's models with the configured IDs, nothing called", () => {
    const real = createModels(
      parseEnv("ai", schemas.ai, {
        GEMINI_API_KEY: "test-key",
        MODEL_FAST: "fast-model",
      }),
    );
    expect(real.language.fast).toMatchObject({ modelId: "fast-model" });
    expect(real.language.chat).toMatchObject({ modelId: "gemini-3.8-flash" });
    expect(real.embedding).toMatchObject({ modelId: "gemini-embedding-2" });
  });
});
