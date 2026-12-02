import { describe, expect, test } from "bun:test";

import {
  APICallError,
  generateText,
  isStepCount,
  NoImageGeneratedError,
  NoObjectGeneratedError,
  streamText,
  tool,
  type ModelMessage,
} from "ai";
import {
  MockEmbeddingModelV4,
  MockImageModelV4,
  MockLanguageModelV4,
  MockSpeechModelV4,
} from "ai/test";
import { z } from "zod";

import { formatPassagesForModel } from "@/lib/chat/contract";
import { proposalSchema } from "@/lib/sources/discover";
import { DISCOVER_OUTPUT_NAME } from "@/lib/sources/discover-contract";
import { parseEnv, schemas } from "@/lib/env";
import type { Settlement } from "@/lib/usage/budget";
import type { Meter } from "@/lib/usage/meter";

import {
  createAi,
  createModels,
  openRouterModelId,
  VideoRefusedError,
  videoTokensOf,
  WebSearchUnavailableError,
  type Models,
} from "./index";
import { InvalidImageError, isImageRefusal } from "./image";
import {
  mockEmbedding,
  mockModels,
  mockImageSize,
  mockPng,
  mockReport,
  mockSpeech,
  mockValue,
  mockWebSearch,
  MOCK_SEARCH_SITE,
} from "./mock";
import { asJsonOutput, inInputOrder } from "./openrouter";

// A meter that lets every call through and records nothing.
const freeMeter: Meter = {
  async start() {
    return { async settle() {} };
  },
};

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

const WAV = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3]);

type SpeechCall = Parameters<MockSpeechModelV4["doGenerate"]>[0];

// The mock speech model has no record of its calls (the language mock has): kept here.
function speechModel(calls: SpeechCall[] = []): MockSpeechModelV4 {
  return new MockSpeechModelV4({
    doGenerate: async (call) => {
      calls.push(call);
      return {
        audio: WAV,
        warnings: [],
        response: { timestamp: new Date(0), modelId: "speech" },
      };
    },
  });
}

type ImageCall = Parameters<MockImageModelV4["doGenerate"]>[0];
type ImageAnswer = Awaited<ReturnType<MockImageModelV4["doGenerate"]>>;

// An image model answering with `images` (base64 or bytes), recording its calls.
function imageModel(
  answer: (call: ImageCall) => Partial<ImageAnswer> = () => ({
    images: [mockPng(4, 3, "x")],
  }),
  calls: ImageCall[] = [],
): MockImageModelV4 {
  return new MockImageModelV4({
    doGenerate: async (call) => {
      calls.push(call);
      return {
        images: [],
        warnings: [],
        response: { timestamp: new Date(0), modelId: "image", headers: undefined },
        ...answer(call),
      };
    },
  });
}

function models(
  overrides: Partial<Models["language"]> = {},
  embedding = embeddingModel(),
  speech = speechModel(),
  image = imageModel(),
) {
  return {
    language: {
      chat: replying("chat"),
      generate: replying("generate"),
      fast: replying("fast"),
      ...overrides,
    },
    video: replying("video"),
    embedding,
    speech,
    image,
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

  test("a refusal without text is a NoObjectGeneratedError with its finish reason", async () => {
    // Gemini's safety block: no parts, finish reason SAFETY. The SDK parses no output
    // then and would throw NoOutputGeneratedError, without the reason.
    const generate = new MockLanguageModelV4({
      doGenerate: {
        content: [],
        finishReason: { unified: "content-filter", raw: "SAFETY" },
        usage: USAGE,
        warnings: [],
      },
    });
    const ai = createAi(models({ generate }));
    const error = await ai
      .generateObject({ model: "generate", prompt: "x", schema: z.object({}) })
      .catch((caught: unknown) => caught);
    expect(NoObjectGeneratedError.isInstance(error)).toBe(true);
    expect((error as NoObjectGeneratedError).finishReason).toBe("content-filter");
  });
});

function dot(x: number[], y: number[]): number {
  return x.reduce((sum, value, index) => sum + value * y[index]!, 0);
}

const MOCK_ENV = parseEnv("ai", schemas.ai, { AI_MOCK: "1" });

describe("speech", () => {
  test("the speech model with the Google options; the audio's bytes", async () => {
    const calls: SpeechCall[] = [];
    const ai = createAi(models({}, embeddingModel(), speechModel(calls)));
    const turns = [{ text: "Hi.", speechMetadata: { speaker: "host", style: "warm" } }];
    const result = await ai.generateSpeech({
      text: "",
      language: "de-DE",
      maxRetries: 0,
      google: { turns },
    });
    expect(result.audio).toEqual(WAV);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      text: "",
      language: "de-DE",
      providerOptions: { google: { turns } },
    });
    // No format asked for: Gemini answers with WAV then (task 4.2).
    expect(calls[0]!.outputFormat).toBeUndefined();
  });
});

// Gemini's answer to a prompt its safety filter blocks (the provider marks it final).
const refuse = () => ({
  images: [],
  isRetryable: false,
  providerMetadata: { google: { finishReason: "IMAGE_SAFETY", images: [] } },
});

describe("images", () => {
  test("one image in the aspect ratio; its type and size from the bytes", async () => {
    const calls: ImageCall[] = [];
    const ai = createAi(
      models({}, embeddingModel(), speechModel(), imageModel(undefined, calls)),
    );
    const image = await ai.generateImage({ prompt: "Draw.", aspectRatio: "16:9" });
    expect(image).toMatchObject({ contentType: "image/png", width: 4, height: 3 });
    expect(image.data).toEqual(mockPng(4, 3, "x"));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ prompt: "Draw.", aspectRatio: "16:9", n: 1 });
  });

  test("an answer that isn't an image fails here, before it is stored", async () => {
    const html = new TextEncoder().encode("<html><script>alert(1)</script></html>");
    const ai = createAi(
      models(
        {},
        embeddingModel(),
        speechModel(),
        imageModel(() => ({ images: [html] })),
      ),
    );
    const error = await ai
      .generateImage({ prompt: "Draw.", aspectRatio: "1:1" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidImageError);
  });

  test("an answer that isn't base64 is an InvalidImageError too (review 5.6 #4)", async () => {
    const ai = createAi(
      models(
        {},
        embeddingModel(),
        speechModel(),
        imageModel(() => ({ images: ["data:image/png;base64,%%%"] })),
      ),
    );
    const error = await ai
      .generateImage({ prompt: "Draw.", aspectRatio: "1:1" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidImageError);
  });

  test("an empty answer is tried once more (billed: not twice), then NoImageGeneratedError", async () => {
    const calls: ImageCall[] = [];
    const ai = createAi(
      models(
        {},
        embeddingModel(),
        speechModel(),
        imageModel(() => ({ images: [] }), calls),
      ),
    );
    const error = await ai
      .generateImage({ prompt: "Draw.", aspectRatio: "1:1" })
      .catch((e: unknown) => e);
    expect(NoImageGeneratedError.isInstance(error)).toBe(true);
    expect(isImageRefusal(error)).toBe(false);
    expect(calls).toHaveLength(2);
  });

  test("Gemini's safety refusal: not retried, and told apart", async () => {
    const calls: ImageCall[] = [];
    const ai = createAi(
      models({}, embeddingModel(), speechModel(), imageModel(refuse, calls)),
    );
    const error = await ai
      .generateImage({ prompt: "Draw.", aspectRatio: "1:1" })
      .catch((e: unknown) => e);
    expect(isImageRefusal(error)).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe("AI_MOCK", () => {
  test("a web search: the found pages as citations, the picks with the query, one made up", async () => {
    const ai = createAi(createModels(MOCK_ENV), { meter: freeMeter });
    const result = await ai.searchWeb({
      model: "fast",
      name: DISCOVER_OUTPUT_NAME,
      instructions: "Pick sources.",
      prompt: "heat islands",
      schema: proposalSchema,
      maxResults: 10,
    });
    const expected = mockWebSearch("heat islands");
    expect(result).toEqual({ output: expected.proposals, found: expected.found });
    expect(result.found[0]?.url).toBe(`${MOCK_SEARCH_SITE}/discover/1`);
    expect(result.output.sources[0]?.title).toBe("Mock source 1: heat islands");
    expect(result.output.sources.at(-1)?.url).toBe(
      `${MOCK_SEARCH_SITE}/discover/made-up`,
    );
  });

  test("every model is a mock", () => {
    const mocked = createModels(MOCK_ENV);
    for (const model of [
      ...Object.values(mocked.language),
      mocked.embedding,
      mocked.speech,
      mocked.image,
    ]) {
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
    const mocks = createModels(MOCK_ENV);
    const ai = createAi(mocks);
    expect(await ai.generateText({ model: "chat", prompt: "Hi" })).toBe(
      "Mock response from mock-chat.",
    );
    const stream = streamText({ model: mocks.language.chat, prompt: "Hi" });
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

  test("structured output: objects in arrays are told apart, however deep", async () => {
    const ai = createAi(createModels(MOCK_ENV));
    // A quiz's shape: each question, and each of its options, distinct.
    const schema = z.object({
      title: z.string(),
      questions: z.array(
        z.object({
          question: z.string(),
          answer: z.object({ text: z.string() }),
          wrong: z.array(z.object({ text: z.string() })),
        }),
      ),
    });
    const value = await ai.generateObject({ model: "generate", prompt: "q", schema });
    expect(value.title).toBe("Mock title");
    expect(value.questions.map((question) => question.question)).toEqual([
      "Mock question 1",
      "Mock question 2",
      "Mock question 3",
    ]);
    expect(value.questions[0]).toEqual({
      question: "Mock question 1",
      answer: { text: "Mock text 1" },
      wrong: [
        { text: "Mock text 1 1" },
        { text: "Mock text 1 2" },
        { text: "Mock text 1 3" },
      ],
    });
  });
});

// A stand-in for task 2.3's search_sources: display data from execute, the contract's text
// from toModelOutput.
function searchSources(passages: number[], { malformed = false } = {}) {
  const queries: string[] = [];
  const search = tool({
    description: "Search the notebook's sources.",
    inputSchema: z.object({ query: z.string() }),
    execute: async ({ query }) => {
      queries.push(query);
      return { passages: passages.map((n) => ({ n, sourceTitle: `Source ${n}` })) };
    },
    toModelOutput: ({ output }) => ({
      type: "text",
      value: malformed
        ? "Something went wrong."
        : formatPassagesForModel(
            output.passages.map(({ n, sourceTitle }) => ({
              n,
              block: `<passage-b>[${n}] ${sourceTitle}\nText ${n}</passage-b>`,
            })),
          ),
    }),
  });
  return { tools: { search_sources: search }, queries };
}

const QUESTION = "What does the budget say about 2027?";

// The chat's bounds (task 2.3): four steps, the last without tools.
async function ask(
  tools: ReturnType<typeof searchSources>["tools"],
  messages: ModelMessage[] = [{ role: "user", content: QUESTION }],
) {
  const mocks = createModels(MOCK_ENV);
  const ai = createAi(mocks);
  const result = ai.streamChat({
    instructions: "Answer from the sources.",
    messages,
    tools,
    prepareStep: ({ stepNumber }) =>
      stepNumber === 3 ? { toolChoice: "none" as const } : undefined,
    stopWhen: isStepCount(4),
    maxOutputTokens: 2048,
  });
  const text = await result.text;
  const steps = await result.steps;
  return { text, steps, chat: mocks.language.chat as MockLanguageModelV4 };
}

// A WAV header's fields (the canonical 44 bytes pcmToWav writes).
function wavHeader(wav: Uint8Array) {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const ascii = (at: number) => new TextDecoder().decode(wav.subarray(at, at + 4));
  return {
    riff: ascii(0),
    wave: ascii(8),
    channels: view.getUint16(22, true),
    rate: view.getUint32(24, true),
    bits: view.getUint16(34, true),
    data: view.getUint32(40, true),
  };
}

const speechCall = (text: string) => ({
  text: "",
  providerOptions: { google: { turns: [{ text }] } },
});

describe("images with the mock", () => {
  test("a real PNG in the aspect ratio, the same for the same prompt", async () => {
    const ai = createAi(createModels(MOCK_ENV));
    const wide = await ai.generateImage({ prompt: "A", aspectRatio: "16:9" });
    expect(wide).toMatchObject({ contentType: "image/png", width: 96, height: 54 });
    const tall = await ai.generateImage({ prompt: "A", aspectRatio: "3:4" });
    expect(tall).toMatchObject({ width: 72, height: 96 });
    const again = await ai.generateImage({ prompt: "A", aspectRatio: "16:9" });
    expect(again.data).toEqual(wide.data);
    const other = await ai.generateImage({ prompt: "B", aspectRatio: "16:9" });
    expect(other.data).not.toEqual(wide.data);
    expect(mockImageSize("1:1")).toEqual([96, 96]);
    expect(mockImageSize(undefined)).toEqual([96, 96]);
  });
});

describe("speech with the mock", () => {
  test("a WAV as Gemini's: 16-bit mono at 24 kHz, a tone as long as each turn", async () => {
    // Without the recording's wait (E2E's).
    const ai = createAi(mockModels({ speechMs: 0 }));
    const turns = [
      { text: "a".repeat(15), speechMetadata: { speaker: "host" } },
      { text: "b".repeat(30), speechMetadata: { speaker: "guest" } },
    ];
    const { audio } = await ai.generateSpeech({ text: "", google: { turns } });
    // One second and two seconds of samples, two bytes each.
    expect(wavHeader(audio)).toEqual({
      riff: "RIFF",
      wave: "WAVE",
      channels: 1,
      rate: 24_000,
      bits: 16,
      data: 3 * 24_000 * 2,
    });
  });

  test("deterministic, and bounded for short and long turns", () => {
    expect(mockSpeech(speechCall("Hello"))).toEqual(mockSpeech(speechCall("Hello")));
    expect(wavHeader(mockSpeech(speechCall(""))).data).toBe(0.3 * 24_000 * 2);
    expect(wavHeader(mockSpeech(speechCall("x".repeat(10_000)))).data).toBe(
      2 * 24_000 * 2,
    );
    // Without turns, the top-level text.
    expect(wavHeader(mockSpeech({ text: "a".repeat(15) })).data).toBe(24_000 * 2);
  });
});

describe("streamChat with the mock (the contract of task 2.0)", () => {
  test("step 1 searches for the question, step 2 cites the passage", async () => {
    const { tools, queries } = searchSources([1]);
    const { text, steps, chat } = await ask(tools);

    expect(queries).toEqual([QUESTION]);
    expect(steps).toHaveLength(2);
    expect(steps[0]!.toolCalls.map((call) => [call.toolName, call.input])).toEqual([
      ["search_sources", { query: QUESTION }],
    ]);
    expect(text).toBe("The sources answer this [1].");

    // What the model got: instructions, bounds, and in step 2 the contract's text.
    const [first, second] = chat.doStreamCalls;
    expect(first!.prompt[0]).toEqual({
      role: "system",
      content: "Answer from the sources.",
    });
    expect(first!.maxOutputTokens).toBe(2048);
    expect(second!.prompt.at(-1)).toMatchObject({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolName: "search_sources",
          output: {
            type: "text",
            value: '{"passages":[1]}\n\n<passage-b>[1] Source 1\nText 1</passage-b>',
          },
        },
      ],
    });
  });

  test("two passages: both cited", async () => {
    const { text } = await ask(searchSources([1, 2]).tools);
    expect(text).toBe("The sources answer this [1]. Another passage adds to it [2].");
  });

  test("no passages: the sources don't cover it", async () => {
    const { text, steps } = await ask(searchSources([]).tools);
    expect(steps).toHaveLength(2);
    expect(text).toBe("The sources don't cover this.");
  });

  test("a malformed tool result counts as no passages", async () => {
    const { text } = await ask(searchSources([1], { malformed: true }).tools);
    expect(text).toBe("The sources don't cover this.");
  });

  test("deterministic, and the query is the last question, not the history", async () => {
    const history: ModelMessage[] = [
      { role: "user", content: "Who wrote it?" },
      { role: "assistant", content: "The city council [1]." },
      { role: "user", content: QUESTION },
    ];
    const first = searchSources([2, 5]);
    const second = searchSources([2, 5]);
    const a = await ask(first.tools, history);
    const b = await ask(second.tools, history);
    expect(first.queries).toEqual([QUESTION]);
    expect(a.text).toBe("The sources answer this [2]. Another passage adds to it [5].");
    expect(b.text).toBe(a.text);
    expect(b.steps[0]!.toolCalls[0]!.toolCallId).toBe(
      a.steps[0]!.toolCalls[0]!.toolCallId,
    );
  });

  test("tools switched off before any search: an answer, no tool call", async () => {
    const { tools, queries } = searchSources([1]);
    const ai = createAi(createModels(MOCK_ENV));
    const result = ai.streamChat({
      instructions: "Answer from the sources.",
      messages: [{ role: "user", content: QUESTION }],
      tools,
      prepareStep: () => ({ toolChoice: "none" as const }),
      stopWhen: isStepCount(4),
    });
    expect(await result.text).toBe("The sources don't cover this.");
    expect(queries).toEqual([]);
  });

  test("a long question is cut to the search query's cap", async () => {
    const { tools, queries } = searchSources([1]);
    await ask(tools, [{ role: "user", content: `  ${"word ".repeat(200)}` }]);
    expect(queries[0]).toHaveLength(300);
    expect(queries[0]!.startsWith("word word")).toBe(true);
  });

  test("the cut never splits an emoji", async () => {
    const { tools, queries } = searchSources([1]);
    await ask(tools, [{ role: "user", content: `${"a".repeat(299)}🔍 more` }]);
    expect(queries[0]).toBe("a".repeat(299));
    expect(queries[0]!.isWellFormed()).toBe(true);
  });

  test("a question without text answers without a search", async () => {
    const { tools, queries } = searchSources([1]);
    const ai = createAi(createModels(MOCK_ENV));
    const result = ai.streamChat({
      instructions: "Answer from the sources.",
      messages: [{ role: "user", content: "   " }],
      tools,
      stopWhen: isStepCount(4),
    });
    expect(await result.text).toBe("The sources don't cover this.");
    expect(queries).toEqual([]);
  });

  test("generated (not streamed) the same way", async () => {
    const { tools, queries } = searchSources([1]);
    const result = await generateText({
      model: createModels(MOCK_ENV).language.chat,
      prompt: QUESTION,
      tools,
      stopWhen: isStepCount(4),
    });
    expect(queries).toEqual([QUESTION]);
    expect(result.text).toBe("The sources answer this [1].");
  });

  test("without the search tool, the plain mock text", async () => {
    const ai = createAi(createModels(MOCK_ENV));
    const result = ai.streamChat({
      instructions: "Hi.",
      messages: [{ role: "user", content: QUESTION }],
      tools: {},
    });
    expect(await result.text).toBe("Mock response from mock-chat.");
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
    expect(real.speech).toMatchObject({ modelId: "gemini-3.8-flash-tts" });
    expect(real.image).toMatchObject({
      provider: "google.generative-ai",
      modelId: "gemini-nano-banana-2.1",
    });
    expect(real.language.chat).toMatchObject({ provider: "google.generative-ai" });
  });

  test("OpenRouter: the language models, the embeddings and the image as google/<id>", () => {
    const real = createModels(
      parseEnv("ai", schemas.ai, {
        LANGUAGE_PROVIDER: "openrouter",
        OPENROUTER_API_KEY: "or-key",
        GEMINI_API_KEY: "test-key",
        MODEL_GENERATE: "anthropic/some-model",
      }),
    );
    expect(real.language.chat).toMatchObject({
      provider: "openrouter",
      modelId: "google/gemini-3.8-flash",
    });
    expect(real.language.fast).toMatchObject({ modelId: "google/gemini-3.5-flash-lite" });
    // An ID that names its vendor is taken as it is.
    expect(real.language.generate).toMatchObject({ modelId: "anthropic/some-model" });
    // The embeddings follow the language models' provider.
    expect(real.embedding).toMatchObject({
      provider: "openrouter",
      modelId: "google/gemini-embedding-2",
    });
    expect(real.speech).toMatchObject({
      provider: "google.generative-ai.speech",
      modelId: "gemini-3.8-flash-tts",
    });
    // The image follows the language models' provider.
    expect(real.image).toMatchObject({
      provider: "openrouter",
      modelId: "google/gemini-nano-banana-2.1",
    });
  });

  test("IMAGE_PROVIDER picks the image's provider alone", () => {
    const keys = { GEMINI_API_KEY: "k", OPENROUTER_API_KEY: "or" };
    const viaOpenRouter = createModels(
      parseEnv("ai", schemas.ai, { ...keys, IMAGE_PROVIDER: "openrouter" }),
    );
    expect(viaOpenRouter.language.chat).toMatchObject({
      provider: "google.generative-ai",
    });
    expect(viaOpenRouter.image).toMatchObject({ provider: "openrouter" });
    const viaGoogle = createModels(
      parseEnv("ai", schemas.ai, {
        ...keys,
        LANGUAGE_PROVIDER: "openrouter",
        IMAGE_PROVIDER: "google",
      }),
    );
    expect(viaGoogle.image).toMatchObject({ provider: "google.generative-ai" });
  });

  test("EMBEDDING_PROVIDER picks the embeddings' provider alone", () => {
    const keys = { GEMINI_API_KEY: "k", OPENROUTER_API_KEY: "or" };
    const viaOpenRouter = createModels(
      parseEnv("ai", schemas.ai, { ...keys, EMBEDDING_PROVIDER: "openrouter" }),
    );
    expect(viaOpenRouter.language.chat).toMatchObject({
      provider: "google.generative-ai",
    });
    expect(viaOpenRouter.embedding).toMatchObject({
      provider: "openrouter",
      modelId: "google/gemini-embedding-2",
      maxEmbeddingsPerCall: 100,
    });
    const viaGoogle = createModels(
      parseEnv("ai", schemas.ai, {
        ...keys,
        LANGUAGE_PROVIDER: "openrouter",
        EMBEDDING_PROVIDER: "google",
      }),
    );
    expect(viaGoogle.embedding).toMatchObject({
      provider: "google.generative-ai",
      modelId: "gemini-embedding-2",
    });
  });

  test("OpenRouter's embedding requests: batches of 100, 768 dimensions, the billed cost", async () => {
    const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] =
      [];
    const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      requests.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body,
      });
      return Response.json({
        object: "list",
        model: "gemini-embedding-2",
        provider: "Google AI Studio",
        // A unit vector along the dimension its input names, scaled by 2.
        data: body.input.map((value, index) => ({
          object: "embedding",
          index,
          embedding: Array.from({ length: 768 }, (_, at) =>
            at === Number(value) % 768 ? 2 : 0,
          ),
        })),
        usage: {
          prompt_tokens: body.input.length * 10,
          total_tokens: body.input.length * 10,
          cost: 0.001,
        },
      });
    }) as typeof fetch;
    const settled: { model: string; cost: number; inputTokens?: number }[] = [];
    const meter: Meter = {
      async start(call) {
        return {
          async settle(settlement) {
            settled.push({ model: call.model, ...settlement });
          },
        };
      },
    };
    const env = parseEnv("ai", schemas.ai, {
      LANGUAGE_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "or-key",
      GEMINI_API_KEY: "gemini-key",
    });
    const ai = createAi(createModels(env, { fetch: fetchStub }), { meter });
    const texts = Array.from({ length: 250 }, (_, index) => String(index));

    const vectors = await ai.embedDocuments(texts);
    const query = await ai.embedQuery("7");

    expect(vectors.map((vector) => vector.indexOf(1))).toEqual(texts.map(Number));
    expect(query[7]).toBe(1);
    expect(requests.map((request) => (request.body.input as string[]).length)).toEqual([
      100, 100, 50, 1,
    ]);
    for (const request of requests) {
      expect(request.url).toBe("https://openrouter.ai/api/v1/embeddings");
      expect(request.headers.get("authorization")).toBe("Bearer or-key");
      expect(request.headers.get("x-openrouter-title")).toBe("LaptopLM");
      expect(request.body).toMatchObject({
        model: "google/gemini-embedding-2",
        dimensions: 768,
      });
      expect(request.body).not.toHaveProperty("user");
    }
    // Each request settles with the cost OpenRouter billed, not the table's.
    expect(settled).toEqual([
      { model: "google/gemini-embedding-2", cost: 0.001, inputTokens: 1000 },
      { model: "google/gemini-embedding-2", cost: 0.001, inputTokens: 1000 },
      { model: "google/gemini-embedding-2", cost: 0.001, inputTokens: 500 },
      { model: "google/gemini-embedding-2", cost: 0.001, inputTokens: 10 },
    ]);
  });

  test("OpenRouter's embeddings: in the inputs' order, by the answer's index (review #2)", async () => {
    const fetchStub = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      const data = body.input.map((value, index) => ({
        object: "embedding",
        index,
        embedding: Array.from({ length: 768 }, (_, at) => (at === Number(value) ? 1 : 0)),
      }));
      return Response.json({ object: "list", model: "m", data: data.toReversed() });
    }) as typeof fetch;
    const env = parseEnv("ai", schemas.ai, {
      EMBEDDING_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "or-key",
      GEMINI_API_KEY: "gemini-key",
    });
    const ai = createAi(createModels(env, { fetch: fetchStub }), { meter: freeMeter });
    const texts = ["3", "1", "4", "1", "5"];
    const vectors = await ai.embedDocuments(texts);
    expect(vectors.map((vector) => vector.indexOf(1))).toEqual([3, 1, 4, 1, 5]);
  });

  test("OpenRouter's error in a 200 body: its code in `data`, unbilled (review #3)", async () => {
    const fetchStub = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({
        error: { code: 402, message: "Insufficient credits" },
      })) as typeof fetch;
    const settled: Settlement[] = [];
    const meter: Meter = {
      async start() {
        return {
          async settle(settlement) {
            settled.push(settlement);
          },
        };
      },
    };
    const env = parseEnv("ai", schemas.ai, {
      EMBEDDING_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "or-key",
      GEMINI_API_KEY: "gemini-key",
    });
    const ai = createAi(createModels(env, { fetch: fetchStub }), { meter });
    const error = await ai.embedQuery("a").catch((e: unknown) => e);
    expect(APICallError.isInstance(error)).toBe(true);
    expect(error).toMatchObject({
      message: "Insufficient credits",
      statusCode: 200,
      data: { code: 402 },
    });
    expect(settled).toEqual([{ cost: 0 }]);
  });

  test("inInputOrder keeps an answer whose indexes don't name each input once", () => {
    const embeddings = [[1], [2]];
    const answer = (data: unknown) => ({
      embeddings,
      warnings: [],
      response: { body: { data } },
    });
    for (const data of [
      undefined,
      [{ index: 0 }],
      [{ index: 0 }, { index: 0 }],
      [{ index: 0 }, { index: 2 }],
      [{ index: 0 }, {}],
    ]) {
      expect(inInputOrder(answer(data)).embeddings).toBe(embeddings);
    }
    expect(inInputOrder(answer([{ index: 1 }, { index: 0 }])).embeddings).toEqual([
      [2],
      [1],
    ]);
  });

  test("OpenRouter's image request: the images endpoint, our key, the bytes checked", async () => {
    const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] =
      [];
    let answer: Uint8Array = mockPng(8, 6, "or");
    const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Response.json({
        created: 0,
        data: [
          { b64_json: Buffer.from(answer).toString("base64"), media_type: "image/jpeg" },
        ],
        usage: { prompt_tokens: 57, completion_tokens: 2735, total_tokens: 2792 },
      });
    }) as typeof fetch;
    const env = parseEnv("ai", schemas.ai, {
      LANGUAGE_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "or-key",
      GEMINI_API_KEY: "gemini-key",
    });
    const ai = createAi(createModels(env, { fetch: fetchStub }));
    const image = await ai.generateImage({ prompt: "Draw.", aspectRatio: "3:4" });
    // The answer's media type is a claim: the bytes are a PNG.
    expect(image).toMatchObject({ contentType: "image/png", width: 8, height: 6 });
    const [request] = requests;
    expect(request?.url).toBe("https://openrouter.ai/api/v1/images");
    expect(request?.headers.get("authorization")).toBe("Bearer or-key");
    expect(request?.headers.get("x-openrouter-title")).toBe("LaptopLM");
    expect(request?.body).toMatchObject({
      model: "google/gemini-nano-banana-2.1",
      prompt: "Draw.",
      aspect_ratio: "3:4",
    });
    expect(request?.body).not.toHaveProperty("user");

    answer = new TextEncoder().encode("<svg onload=alert(1)>");
    const error = await ai
      .generateImage({ prompt: "Draw.", aspectRatio: "3:4" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidImageError);
  });

  test("the mapping", () => {
    expect(openRouterModelId("gemini-3.5-flash")).toBe("google/gemini-3.5-flash");
    expect(openRouterModelId("google/gemini-3.5-flash")).toBe("google/gemini-3.5-flash");
  });

  test("OpenRouter: a tool's text result goes as JSON, whole", async () => {
    const PASSAGES =
      '{"passages":[1]}\n\n<passage-x>[1] Report\nRevenue {"rose": 12}.\n</passage-x>';
    const bodies: { messages: { role: string; content: unknown }[] }[] = [];
    const replies = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "search", arguments: '{"query":"revenue"}' },
          },
        ],
      },
      { role: "assistant", content: "It rose [1]." },
    ];
    const fetchStub = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const message = replies[bodies.length - 1];
      return Response.json({
        id: `gen-${bodies.length}`,
        model: "google/gemini-3.8-flash",
        choices: [
          {
            index: 0,
            message,
            finish_reason: message?.content === null ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      });
    }) as typeof fetch;
    const env = parseEnv("ai", schemas.ai, {
      LANGUAGE_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "or-key",
      GEMINI_API_KEY: "gemini-key",
    });
    const result = await generateText({
      model: createModels(env, { fetch: fetchStub }).language.chat,
      prompt: "Revenue?",
      tools: {
        search: tool({
          inputSchema: z.object({ query: z.string() }),
          execute: async () => "display data",
          toModelOutput: () => ({ type: "text", value: PASSAGES }),
        }),
      },
      stopWhen: isStepCount(2),
    });
    expect(result.text).toBe("It rose [1].");
    const toolMessage = bodies[1]?.messages.find((message) => message.role === "tool");
    expect(JSON.parse(String(toolMessage?.content))).toEqual({ result: PASSAGES });
  });

  test("asJsonOutput: text and text-only content as JSON, the rest as it is", () => {
    expect(asJsonOutput({ type: "text", value: "a {}" })).toEqual({
      type: "json",
      value: { result: "a {}" },
    });
    expect(asJsonOutput({ type: "error-text", value: "failed" })).toEqual({
      type: "error-json",
      value: { error: "failed" },
    });
    expect(
      asJsonOutput({
        type: "content",
        value: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      }),
    ).toEqual({ type: "json", value: { result: "a\n\nb" } });
    const json = { type: "json" as const, value: { n: 1 } };
    expect(asJsonOutput(json)).toBe(json);
  });

  test("OpenRouter's request: our key, the app's name only, low reasoning", async () => {
    const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] =
      [];
    const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Response.json({
        id: "gen-1",
        model: "google/gemini-3.5-flash-lite",
        provider: "Google",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: '{"summary":"Short."}' },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      });
    }) as typeof fetch;
    const env = parseEnv("ai", schemas.ai, {
      LANGUAGE_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "or-key",
      GEMINI_API_KEY: "gemini-key",
    });
    const ai = createAi(createModels(env, { fetch: fetchStub }));
    const output = await ai.generateObject({
      model: "fast",
      prompt: "Summarize.",
      schema: z.object({ summary: z.string() }),
      maxOutputTokens: 2048,
    });
    expect(output).toEqual({ summary: "Short." });

    const [request] = requests;
    expect(request?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(request?.headers.get("authorization")).toBe("Bearer or-key");
    expect(request?.headers.get("x-openrouter-title")).toBe("LaptopLM");
    expect(request?.headers.get("http-referer")).toBeNull();
    expect(JSON.stringify([...request!.headers])).not.toContain("gemini-key");
    expect(request?.body).toMatchObject({
      model: "google/gemini-3.5-flash-lite",
      max_tokens: 2048,
      reasoning: { effort: "low" },
      response_format: { type: "json_schema" },
      // The billed cost comes back in the usage (the budget, review 6.1 #6).
      usage: { include: true },
    });
    // Nothing about the user: no `user` field.
    expect(request?.body).not.toHaveProperty("user");

    // Another vendor's model keeps its own reasoning default (review: Anthropic's `low`
    // is a 1,024-token budget).
    const other = createAi(
      createModels({ ...env, MODEL_FAST: "anthropic/some-model" }, { fetch: fetchStub }),
    );
    await other.generateObject({
      model: "fast",
      prompt: "Summarize.",
      schema: z.object({ summary: z.string() }),
    });
    expect(requests[1]?.body.model).toBe("anthropic/some-model");
    expect(requests[1]?.body).not.toHaveProperty("reasoning");
    expect(requests[1]?.body).toMatchObject({ usage: { include: true } });
  });

  test("searchWeb: OpenRouter's web plugin (Parallel, turbo), the citations as the found pages", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchStub = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        id: "gen-1",
        model: "google/gemini-3.5-flash-lite",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: '{"picks":["https://a.example/1"]}',
              annotations: [
                {
                  type: "url_citation",
                  url_citation: {
                    url: "https://a.example/1",
                    title: "Page A",
                    content: "…",
                    start_index: 0,
                    end_index: 0,
                  },
                },
                {
                  type: "url_citation",
                  url_citation: { url: "https://b.example/2", title: "Page B" },
                },
              ],
            },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 3000,
          completion_tokens: 700,
          total_tokens: 3700,
          cost: 0.0038,
        },
      });
    }) as typeof fetch;
    const env = parseEnv("ai", schemas.ai, {
      LANGUAGE_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "or-key",
      GEMINI_API_KEY: "gemini-key",
    });
    const settled: Settlement[] = [];
    const meter: Meter = {
      async start() {
        return {
          async settle(settlement) {
            settled.push(settlement);
          },
        };
      },
    };
    const ai = createAi(createModels(env, { fetch: fetchStub }), { meter });
    const result = await ai.searchWeb({
      model: "fast",
      instructions: "Pick sources.",
      prompt: "heat islands",
      schema: z.object({ picks: z.array(z.string()) }),
      maxResults: 10,
    });
    expect(result).toEqual({
      output: { picks: ["https://a.example/1"] },
      found: [
        { url: "https://a.example/1", title: "Page A" },
        { url: "https://b.example/2", title: "Page B" },
      ],
    });
    expect(bodies[0]).toMatchObject({
      plugins: [{ id: "web", engine: "parallel", mode: "turbo", max_results: 10 }],
      response_format: { type: "json_schema" },
      usage: { include: true },
    });
    // The search's price is in OpenRouter's cost, which the budget settles with.
    expect(settled).toEqual([{ cost: 0.0038, inputTokens: 3000, outputTokens: 700 }]);
  });

  test("searchWeb needs OpenRouter: Gemini directly has no web plugin", async () => {
    const env = parseEnv("ai", schemas.ai, { GEMINI_API_KEY: "gemini-key" });
    const fetchStub = (async () => {
      throw new Error("no request expected");
    }) as unknown as typeof fetch;
    const ai = createAi(createModels(env, { fetch: fetchStub }), { meter: freeMeter });
    await expect(
      ai.searchWeb({
        model: "fast",
        prompt: "heat islands",
        schema: z.object({ picks: z.array(z.string()) }),
        maxResults: 10,
      }),
    ).rejects.toBeInstanceOf(WebSearchUnavailableError);
  });
});

// Studio reports (task 3.4): streamed text without tools.
describe("streamGenerate with the mock", () => {
  const mocks = createModels(MOCK_ENV);
  const ai = createAi(mocks);

  test("a prompt with numbered passages gets a report citing the first one", async () => {
    const result = ai.streamGenerate({
      model: "generate",
      instructions:
        "Write an FAQ. Passages are between <passage-abc123> and </passage-abc123>.",
      prompt:
        "<passage-abc123>[4] Title\nText\n</passage-abc123>\n\n<passage-abc123>[5] T",
      maxOutputTokens: 4096,
    });
    expect(await result.text).toBe(mockReport("mock-generate", 4));
    const generate = mocks.language.generate as MockLanguageModelV4;
    expect(generate.doStreamCalls[0]!.maxOutputTokens).toBe(4096);
  });

  test("passages the instructions don't announce: no report (review 3.4 #6)", async () => {
    const result = ai.streamGenerate({
      model: "generate",
      instructions: "Summarize the source.",
      prompt: "A source quoting <passage-abc123>[1] Title",
    });
    expect(await result.text).toBe("Mock response from mock-generate.");
  });

  test("any other prompt: the plain mock response, streamed", async () => {
    const result = ai.streamGenerate({
      model: "fast",
      instructions: "Hi",
      prompt: "Hello",
    });
    const deltas: string[] = [];
    for await (const delta of result.textStream) deltas.push(delta);
    expect(deltas.join("")).toBe("Mock response from mock-fast.");
  });
});

// Gemini's answer to generateContent, with the usage it reports for a video.
function geminiStub(requests: { url: string; body: Record<string, unknown> }[]) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return Response.json({
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ text: '{"segments":[{"start":"00:00","text":"Hi."}]}' }],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: {
        promptTokenCount: 3079,
        candidatesTokenCount: 785,
        totalTokenCount: 3864,
        promptTokensDetails: [
          { modality: "VIDEO", tokenCount: 3001 },
          { modality: "TEXT", tokenCount: 78 },
        ],
      },
    });
  }) as typeof fetch;
}

// Gemini's provider metadata with a prompt's token details.
const usage = (details: unknown) => ({
  google: { usageMetadata: { promptTokensDetails: details } },
});

describe("a YouTube video, read by Gemini", () => {
  test("its watch URL only, clipped, its audio at low resolution, Gemini directly with OpenRouter", async () => {
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    const calls: { model: string; estimate: number; settled?: Settlement }[] = [];
    const meter: Meter = {
      async start(call) {
        const entry: (typeof calls)[number] = {
          model: call.model,
          estimate: call.estimate,
        };
        calls.push(entry);
        return {
          async settle(settlement) {
            entry.settled = settlement;
          },
        };
      },
    };
    const env = parseEnv("ai", schemas.ai, {
      LANGUAGE_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "or-key",
      GEMINI_API_KEY: "gemini-key",
    });
    const ai = createAi(createModels(env, { fetch: geminiStub(requests) }), { meter });
    const answer = await ai.readVideo({
      videoId: "aircAruvnKk",
      endSeconds: 120,
      instructions: "Transcribe.",
      prompt: "Transcribe this video.",
      schema: z.object({
        segments: z.array(z.object({ start: z.string(), text: z.string() })),
      }),
      name: "audio_transcript",
      maxOutputTokens: 2048,
    });
    expect(answer).toEqual({
      output: { segments: [{ start: "00:00", text: "Hi." }] },
      videoTokens: 3001,
    });
    // One request, to Gemini: the SDK didn't fetch the video itself.
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
    );
    const body = requests[0]!.body as {
      contents: { parts: Record<string, unknown>[] }[];
      generationConfig: Record<string, unknown>;
    };
    expect(body.contents[0]!.parts[1]).toEqual({
      fileData: {
        mimeType: "video/mp4",
        fileUri: "https://www.youtube.com/watch?v=aircAruvnKk",
      },
      mediaResolution: { level: "MEDIA_RESOLUTION_LOW" },
      videoMetadata: { endOffset: "120s", contentLayers: ["AUDIO"] },
    });
    expect(body.generationConfig).toMatchObject({
      mediaResolution: "MEDIA_RESOLUTION_LOW",
    });
    // Estimated by the clip's seconds (32 tokens a second, Gemini's documented rate),
    // settled by what it billed: 3,079 tokens in, 785 out at gemini-3.5-flash-lite's price.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe("gemini-3.5-flash-lite");
    expect(calls[0]!.estimate).toBeGreaterThan((120 * 32 * 0.3 + 2048 * 2.5) / 1e6);
    expect(calls[0]!.settled).toMatchObject({ inputTokens: 3079, outputTokens: 785 });
    expect(calls[0]!.settled!.cost).toBeCloseTo((3079 * 0.3 + 785 * 2.5) / 1e6, 10);
  });

  test("the video's tokens: its VIDEO and AUDIO entries; none of them is unknown (review)", () => {
    expect(
      videoTokensOf(
        usage([
          { modality: "VIDEO", tokenCount: 3001 },
          { modality: "TEXT", tokenCount: 78 },
        ]),
      ),
    ).toBe(3001);
    expect(videoTokensOf(usage([{ modality: "VIDEO", tokenCount: 0 }]))).toBe(0);
    expect(videoTokensOf(usage([{ modality: "TEXT", tokenCount: 80 }]))).toBeUndefined();
    expect(videoTokensOf(usage([]))).toBeUndefined();
    expect(videoTokensOf(undefined)).toBeUndefined();
  });

  test("a recitation stop (production, 2026-12-02): VideoRefusedError with Gemini's reason", async () => {
    const env = parseEnv("ai", schemas.ai, { GEMINI_API_KEY: "gemini-key" });
    const stopped = (async () =>
      Response.json({
        candidates: [{ finishReason: "RECITATION", index: 0 }],
        usageMetadata: {
          promptTokenCount: 28145,
          totalTokenCount: 28145,
          promptTokensDetails: [{ modality: "VIDEO", tokenCount: 28003 }],
        },
      })) as unknown as typeof fetch;
    const settled: Settlement[] = [];
    const meter: Meter = {
      async start() {
        return {
          async settle(settlement) {
            settled.push(settlement);
          },
        };
      },
    };
    const ai = createAi(createModels(env, { fetch: stopped }), { meter });
    const error = await ai
      .readVideo({
        videoId: "aircAruvnKk",
        endSeconds: 600,
        instructions: "x",
        prompt: "x",
        schema: z.object({ segments: z.array(z.string()) }),
        maxOutputTokens: 1024,
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VideoRefusedError);
    expect((error as VideoRefusedError).reason).toBe("RECITATION");
    expect((error as VideoRefusedError).recitation).toBe(true);
    // Billed for the video it read.
    expect(settled[0]).toMatchObject({ inputTokens: 28145 });
  });

  test("a filter's stop after part of an answer is a VideoRefusedError too (review)", async () => {
    const env = parseEnv("ai", schemas.ai, { GEMINI_API_KEY: "gemini-key" });
    const partial = (async () =>
      Response.json({
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ text: '{"segments":[{"start":"00:00","te' }],
            },
            finishReason: "RECITATION",
          },
        ],
        usageMetadata: { promptTokenCount: 15000, candidatesTokenCount: 12 },
      })) as unknown as typeof fetch;
    const ai = createAi(createModels(env, { fetch: partial }), { meter: freeMeter });
    const error = await ai
      .readVideo({
        videoId: "aircAruvnKk",
        endSeconds: 600,
        instructions: "x",
        prompt: "x",
        schema: z.object({
          segments: z.array(z.object({ start: z.string(), text: z.string() })),
        }),
        maxOutputTokens: 1024,
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VideoRefusedError);
    expect((error as VideoRefusedError).reason).toBe("RECITATION");
  });

  test("anything but a video ID is refused before a request", async () => {
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    const env = parseEnv("ai", schemas.ai, { GEMINI_API_KEY: "gemini-key" });
    const ai = createAi(createModels(env, { fetch: geminiStub(requests) }), {
      meter: freeMeter,
    });
    for (const videoId of [
      "https://evil.example/x",
      "aircAruvnKk&list=1",
      "aircAruvnKk/../x",
      "short",
      "",
    ]) {
      await expect(
        ai.readVideoText({
          videoId,
          endSeconds: 1,
          instructions: "x",
          prompt: "x",
          maxOutputTokens: 8,
        }),
      ).rejects.toThrow(/Not a YouTube video ID/);
    }
    expect(requests).toHaveLength(0);
  });
});
