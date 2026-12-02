import { describe, expect, spyOn, test } from "bun:test";

import { APICallError, isStepCount, RetryError, tool } from "ai";
import {
  MockLanguageModelV4,
  type MockImageModelV4,
  type MockSpeechModelV4,
} from "ai/test";
import { z } from "zod";

import { pcmToWav } from "@/lib/audio/join";
import { LimitError, MESSAGES } from "@/lib/usage/errors";
import type { Settlement } from "@/lib/usage/budget";
import type { Meter } from "@/lib/usage/meter";
import { withUsage } from "@/lib/usage/scope";

import { createAi, type Models } from "./index";
import {
  DEFAULT_OUTPUT_TOKENS,
  embeddingSettlement,
  estimateInputTokens,
  failedSettlement,
  languageSettlement,
  meterModels,
  spokenChars,
  UNCLIPPED_VIDEO_SECONDS,
  unbilled,
  wavSeconds,
  WEB_SEARCH_FEE_USD,
  webSearchFee,
} from "./metered";
import { IMAGE_PRICE_USD } from "./image";
import { mockModels } from "./mock";

// A call's options with OpenRouter's web plugin.
const web = (max_results?: number) => ({
  providerOptions: { openrouter: { plugins: [{ id: "web", max_results }] } },
});

// The metering of every model call (task 6.1), with a meter that records instead of the
// database's (src/lib/usage/budget.test.ts tests that one).

type Recorded = {
  model: string;
  estimate: number;
  feature: string;
  userId: string | null;
  settled?: Settlement;
};

function recorder() {
  const calls: Recorded[] = [];
  const meter: Meter = {
    async start(call) {
      const scope = await call.scope();
      const entry: Recorded = {
        model: call.model,
        estimate: call.estimate,
        feature: scope.feature,
        userId: scope.userId,
      };
      calls.push(entry);
      return {
        async settle(settlement) {
          entry.settled ??= settlement;
        },
      };
    },
  };
  return { calls, meter };
}

// A meter with no budget left.
const refusing: Meter = {
  async start() {
    throw new LimitError("budget", MESSAGES.budget);
  },
};

const USAGE = {
  inputTokens: {
    total: 1000,
    noCache: 1000,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 200, text: 200, reasoning: undefined },
};

// The helpers every call site uses (src/lib/ai/index.ts), each once.
async function callEveryHelper(ai: ReturnType<typeof createAi>) {
  await ai.embedDocuments(["a document"]);
  await ai.embedQuery("a query");
  await ai.generateText({ model: "fast", prompt: "Hi" });
  await ai.generateObject({
    model: "generate",
    prompt: "Hi",
    schema: z.object({ a: z.string() }),
  });
  await ai.generateSpeech({ text: "Hello there." });
  await ai.streamChat({
    instructions: "Answer.",
    messages: [{ role: "user", content: "Hi" }],
    tools: {},
  }).text;
  await ai.streamGenerate({ model: "generate", instructions: "Write.", prompt: "Hi" })
    .text;
  await ai.generateImage({ prompt: "An infographic", aspectRatio: "16:9" });
}

describe("every model call is reserved and settled", () => {
  test("each helper's call, with the model's ID and an estimate above 0", async () => {
    const { calls, meter } = recorder();
    await callEveryHelper(createAi(mockModels(), { meter }));
    expect(calls.map((call) => call.model)).toEqual([
      "mock-embedding",
      "mock-embedding",
      "mock-fast",
      "mock-generate",
      "mock-speech",
      "mock-chat",
      "mock-generate",
      "mock-image",
    ]);
    for (const call of calls) {
      expect(call.estimate).toBeGreaterThan(0);
      expect(call.settled).toBeDefined();
    }
  });

  test("a refused reservation: no helper reaches the provider", async () => {
    const models = mockModels();
    const speak = spyOn(models.speech as MockSpeechModelV4, "doGenerate");
    const draw = spyOn(models.image as MockImageModelV4, "doGenerate");
    const ai = createAi(models, { meter: refusing });
    const attempts = [
      ai.embedDocuments(["a"]),
      ai.embedQuery("a"),
      ai.generateText({ model: "fast", prompt: "Hi" }),
      ai.generateObject({
        model: "generate",
        prompt: "Hi",
        schema: z.object({ a: z.string() }),
      }),
      ai.generateSpeech({ text: "Hello." }),
      ai.streamChat({
        instructions: "A.",
        messages: [{ role: "user", content: "Hi" }],
        tools: {},
      }).text,
      ai.streamGenerate({ model: "generate", instructions: "W.", prompt: "Hi" }).text,
      ai.generateImage({ prompt: "An infographic", aspectRatio: "16:9" }),
    ];
    for (const attempt of attempts) {
      const error: unknown = await attempt.then(
        () => undefined,
        (rejected: unknown) => rejected,
      );
      expect(error).toBeDefined();
    }
    const language = models.language as Record<string, MockLanguageModelV4>;
    for (const model of Object.values(language)) {
      expect(model.doGenerateCalls).toHaveLength(0);
      expect(model.doStreamCalls).toHaveLength(0);
    }
    expect(
      (models.embedding as unknown as { doEmbedCalls: unknown[] }).doEmbedCalls,
    ).toHaveLength(0);
    expect(speak).not.toHaveBeenCalled();
    expect(draw).not.toHaveBeenCalled();
  });

  test("the refusal is the LimitError itself, for the callers to map", async () => {
    const ai = createAi(mockModels(), { meter: refusing });
    const error = await ai.generateText({ model: "fast", prompt: "Hi" }).catch((e) => e);
    expect(error).toBeInstanceOf(LimitError);
    expect(error.message).toBe(MESSAGES.budget);
  });

  test("a multi-step answer reserves each step, with the step's own input", async () => {
    const { calls, meter } = recorder();
    let step = 0;
    const chat = new MockLanguageModelV4({
      modelId: "gemini-3.8-flash",
      doStream: async () => {
        step++;
        const parts =
          step === 1
            ? [
                {
                  type: "tool-call" as const,
                  toolCallId: "1",
                  toolName: "look",
                  input: '{"q":"x"}',
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: undefined },
                  usage: USAGE,
                },
              ]
            : [
                { type: "text-start" as const, id: "t" },
                { type: "text-delta" as const, id: "t", delta: "Done." },
                { type: "text-end" as const, id: "t" },
                {
                  type: "finish" as const,
                  finishReason: { unified: "stop" as const, raw: undefined },
                  usage: USAGE,
                },
              ];
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const part of parts) controller.enqueue(part);
              controller.close();
            },
          }),
        };
      },
    });
    const models = mockModels();
    const ai = createAi({ ...models, language: { ...models.language, chat } }, { meter });
    const look = tool({
      inputSchema: z.object({ q: z.string() }),
      execute: async () => "x".repeat(30_000),
    });
    const result = ai.streamChat({
      instructions: "Answer.",
      messages: [{ role: "user", content: "Hi" }],
      tools: { look },
      stopWhen: isStepCount(4),
      maxOutputTokens: 2048,
    });
    expect(await result.text).toBe("Done.");
    expect(calls).toHaveLength(2);
    // The second step carries the tool's 30,000 characters.
    expect(calls[1]!.estimate).toBeGreaterThan(calls[0]!.estimate);
    // Settled with each step's usage at gemini-3.8-flash's price.
    const expected = (1000 * 0.825 + 200 * 4.125) / 1_000_000;
    for (const call of calls) expect(call.settled?.cost).toBeCloseTo(expected, 10);
  });
});

describe("the scope: whose call and what for", () => {
  test("the user and feature the helper was called in", async () => {
    const { calls, meter } = recorder();
    const ai = createAi(mockModels(), { meter });
    await withUsage({ feature: "chat", userId: "user-1" }, () =>
      ai.generateText({ model: "fast", prompt: "Hi" }),
    );
    await ai.generateText({ model: "fast", prompt: "Hi" });
    expect(calls.map(({ feature, userId }) => ({ feature, userId }))).toEqual([
      { feature: "chat", userId: "user-1" },
      { feature: "unscoped", userId: null },
    ]);
  });

  test("a stream read outside the scope: its steps and its tools' calls keep it", async () => {
    const { calls, meter } = recorder();
    const ai = createAi(mockModels(), { meter });
    const look = tool({
      inputSchema: z.object({ query: z.string() }),
      // The search tool embeds the query (src/lib/chat/search-tool.ts).
      execute: async ({ query }) => {
        await ai.embedQuery(query);
        return "[1] A passage.";
      },
    });
    const result = withUsage({ feature: "chat", userId: "user-2" }, () =>
      ai.streamChat({
        instructions: "Answer.",
        messages: [{ role: "user", content: "What about it?" }],
        tools: { search_sources: look },
        stopWhen: isStepCount(3),
      }),
    );
    // Read here, outside withUsage, as Next reads the response body.
    await result.text;
    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) {
      expect({ feature: call.feature, userId: call.userId }).toEqual({
        feature: "chat",
        userId: "user-2",
      });
    }
  });

  test("an owner looked up for each call (a notebook can change hands meanwhile)", async () => {
    const { calls, meter } = recorder();
    const ai = createAi(mockModels(), { meter });
    let lookups = 0;
    await withUsage(
      {
        feature: "ingest-source",
        owner: async () => {
          lookups++;
          return "owner-1";
        },
      },
      async () => {
        await ai.generateText({ model: "fast", prompt: "A" });
        await ai.embedDocuments(["B"]);
      },
    );
    expect(lookups).toBe(2);
    expect(calls.map((call) => call.userId)).toEqual(["owner-1", "owner-1"]);
  });
});

function audio(data: Uint8Array | string): number {
  return estimateInputTokens({
    prompt: [
      {
        role: "user",
        content: [
          { type: "file", mediaType: "audio/mpeg", data: { type: "data", data } },
        ],
      },
    ],
  });
}

const video = (videoMetadata?: { [key: string]: string | string[] }) =>
  estimateInputTokens({
    prompt: [
      {
        role: "user",
        content: [
          {
            type: "file",
            mediaType: "video/mp4",
            data: {
              type: "url",
              url: new URL("https://www.youtube.com/watch?v=aircAruvnKk"),
            },
            providerOptions: videoMetadata ? { google: { videoMetadata } } : undefined,
          },
        ],
      },
    ],
  });

const status = (statusCode: number) =>
  new APICallError({
    message: "x",
    url: "https://example.invalid",
    requestBodyValues: {},
    statusCode,
  });

describe("estimates and settlements", () => {
  test("an image: IMAGE_PRICE_USD each", async () => {
    const { calls, meter } = recorder();
    await createAi(mockModels(), { meter }).generateImage({
      prompt: "An infographic",
      aspectRatio: "16:9",
    });
    expect(calls[0]).toMatchObject({ model: "mock-image", estimate: IMAGE_PRICE_USD });
    expect(calls[0]!.settled).toMatchObject({ cost: IMAGE_PRICE_USD, units: 1 });
  });

  test("input: text by characters, an image at a fixed count however large", () => {
    const text = estimateInputTokens({
      prompt: [{ role: "user", content: [{ type: "text", text: "x".repeat(3000) }] }],
    });
    expect(text).toBe(1000);
    const image = estimateInputTokens({
      prompt: [
        {
          role: "user",
          content: [
            {
              type: "file",
              mediaType: "image/png",
              data: { type: "data", data: new Uint8Array(5_000_000) },
            },
          ],
        },
      ],
    });
    expect(image).toBe(1500);
  });

  test("input: audio by its length, as our 32 kbit/s MP3 (base64 too)", () => {
    // Ten minutes: 2.4 MB, 32 tokens a second (not 800,000 tokens of "characters").
    expect(audio(new Uint8Array(600 * 4000))).toBe(19_200);
    expect(audio(Buffer.from(new Uint8Array(4000)).toString("base64"))).toBe(32);
  });

  test("a call without maxOutputTokens is estimated at DEFAULT_OUTPUT_TOKENS", async () => {
    const { calls, meter } = recorder();
    const models = mockModels();
    const fast = new MockLanguageModelV4({
      modelId: "gemini-3.5-flash-lite",
      doGenerate: async () => ({
        content: [{ type: "text", text: "Ok" }],
        finishReason: { unified: "stop", raw: undefined },
        usage: USAGE,
        warnings: [],
      }),
    });
    const ai = createAi({ ...models, language: { ...models.language, fast } }, { meter });
    await ai.generateText({ model: "fast", prompt: "" });
    expect(calls[0]!.estimate).toBeCloseTo((DEFAULT_OUTPUT_TOKENS * 2.5) / 1_000_000, 10);
    expect(calls[0]!.settled).toEqual({
      cost: (1000 * 0.3 + 200 * 2.5) / 1_000_000,
      inputTokens: 1000,
      outputTokens: 200,
    });
  });

  test("a web search: its fee and its results' tokens in the estimate, the fee settled without OpenRouter's cost", async () => {
    const { calls, meter } = recorder();
    const models = mockModels();
    const fast = new MockLanguageModelV4({
      provider: "mock",
      modelId: "gemini-3.5-flash-lite",
      doGenerate: async () => ({
        content: [{ type: "text", text: '{"picks":[]}' }],
        finishReason: { unified: "stop", raw: undefined },
        usage: USAGE,
        warnings: [],
      }),
    });
    const ai = createAi({ ...models, language: { ...models.language, fast } }, { meter });
    await ai.searchWeb({
      model: "fast",
      prompt: "",
      schema: z.object({ picks: z.array(z.string()) }),
      maxResults: 10,
      maxOutputTokens: 100,
    });
    // 10 results of 1,000 tokens each besides the (empty) prompt and its schema.
    expect(calls[0]!.estimate).toBeGreaterThan(
      (10_000 * 0.3 + 100 * 2.5) / 1_000_000 + WEB_SEARCH_FEE_USD,
    );
    expect(calls[0]!.settled).toEqual({
      cost: (1000 * 0.3 + 200 * 2.5) / 1_000_000 + WEB_SEARCH_FEE_USD,
      inputTokens: 1000,
      outputTokens: 200,
    });
    // OpenRouter's cost includes the fee.
    expect(
      languageSettlement(
        "google/gemini-3.5-flash-lite",
        USAGE,
        { openrouter: { usage: { cost: 0.0038 } } },
        1,
        WEB_SEARCH_FEE_USD,
      ).cost,
    ).toBe(0.0038);
  });

  test("webSearchFee: Parallel's price per request and further result; nothing without the plugin", () => {
    expect(webSearchFee(web(10))).toEqual({ fee: 0.001, resultTokens: 10_000 });
    expect(webSearchFee(web(12)).fee).toBeCloseTo(0.003, 10);
    expect(webSearchFee(web())).toEqual({ fee: 0.001, resultTokens: 5000 });
    expect(webSearchFee({})).toEqual({ fee: 0, resultTokens: 0 });
    expect(
      webSearchFee({
        providerOptions: { openrouter: { plugins: [{ id: "file-parser" }] } },
      }),
    ).toEqual({ fee: 0, resultTokens: 0 });
  });

  test("OpenRouter's own cost wins over the table", () => {
    const settled = languageSettlement(
      "google/gemini-3.8-flash",
      USAGE,
      { openrouter: { usage: { cost: 0.0123 } } },
      1,
    );
    expect(settled).toEqual({ cost: 0.0123, inputTokens: 1000, outputTokens: 200 });
  });

  test("embeddings: OpenRouter's cost, else the tokens at the table's price", () => {
    expect(
      embeddingSettlement(
        "google/gemini-embedding-2",
        {
          usage: { tokens: 790 },
          providerMetadata: { openrouter: { usage: { cost: 0.000158 } } },
        },
        500,
      ),
    ).toEqual({ cost: 0.000158, inputTokens: 790 });
    expect(
      embeddingSettlement("gemini-embedding-2", { usage: { tokens: 1000 } }, 500),
    ).toEqual({ cost: (1000 * 0.2) / 1_000_000, inputTokens: 1000 });
    // No usage (Gemini's single embedding): the estimated tokens.
    expect(embeddingSettlement("gemini-embedding-2", {}, 500)).toEqual({
      cost: (500 * 0.2) / 1_000_000,
      inputTokens: 500,
    });
  });

  test("no usage at all: the estimate", () => {
    const none = {
      inputTokens: {
        total: undefined,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    };
    expect(languageSettlement("gemini-3.8-flash", none, undefined, 0.5)).toEqual({
      cost: 0.5,
    });
  });

  test("input: a video by its URL by its clip's seconds, audio alone at 32 a second", () => {
    expect(video({ endOffset: "3601s", contentLayers: ["AUDIO"] })).toBe(3601 * 32);
    expect(
      video({ startOffset: "600s", endOffset: "601s", contentLayers: ["AUDIO"] }),
    ).toBe(32);
    // With frames: Gemini's default resolution's rate, which errs high.
    expect(video({ endOffset: "10s" })).toBe(3000);
    // Unclipped: its length is unknown.
    expect(video()).toBe(UNCLIPPED_VIDEO_SECONDS * 300);
  });

  test("unbilled: an error status or the budget's refusal; not an abort", () => {
    expect(unbilled(status(503))).toBe(true);
    expect(unbilled(status(403))).toBe(true);
    expect(unbilled(new LimitError("budget", MESSAGES.budget))).toBe(true);
    expect(
      unbilled(
        new RetryError({
          message: "x",
          reason: "maxRetriesExceeded",
          errors: [status(503), status(429)],
        }),
      ),
    ).toBe(true);
    // A retry after a dropped connection (maybe billed) isn't unbilled (review).
    expect(
      unbilled(
        new RetryError({
          message: "x",
          reason: "maxRetriesExceeded",
          errors: [
            new Error("socket hang up"),
            new LimitError("budget", MESSAGES.budget),
          ],
        }),
      ),
    ).toBe(false);
    expect(unbilled(new DOMException("Aborted", "AbortError"))).toBe(false);
    expect(unbilled(new Error("socket hang up"))).toBe(false);
  });

  test("a provider's error status costs nothing; an abort or a cut stream the estimate", () => {
    const refused = new APICallError({
      message: "Rate limited",
      url: "https://example.invalid",
      requestBodyValues: {},
      statusCode: 429,
    });
    expect(failedSettlement(refused, 0.2)).toEqual({ cost: 0 });
    // OpenRouter's error in a 200 body (review 6.1 #5).
    const inBody = new APICallError({
      message: "Provider returned error",
      url: "https://openrouter.ai/api/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 200,
      data: { error: { code: 502, message: "Provider returned error" } },
    });
    expect(failedSettlement(inBody, 0.2)).toEqual({ cost: 0 });
    expect(failedSettlement(new DOMException("Aborted", "AbortError"), 0.2)).toEqual({
      cost: 0.2,
    });
  });

  test("a stream cancelled by its reader settles at the estimate", async () => {
    const { calls, meter } = recorder();
    // A model that sends one part, then nothing until it's cancelled.
    const slow = new MockLanguageModelV4({
      modelId: "gemini-3.8-flash",
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "t" });
          },
        }),
      }),
    });
    const models: Models = {
      ...mockModels(),
      language: { chat: slow, generate: slow, fast: slow },
    };
    const chat = meterModels(models, meter, async () => ({ feature: "t", userId: null }))
      .language.chat as MockLanguageModelV4;
    const { stream } = await chat.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      maxOutputTokens: 100,
    });
    const reader = stream.getReader();
    expect((await reader.read()).value).toEqual({ type: "text-start", id: "t" });
    await reader.cancel();
    expect(calls[0]?.settled).toEqual({ cost: calls[0]!.estimate });
  });

  test("speech: by its WAV's length when the provider reports no usage", async () => {
    const { calls, meter } = recorder();
    const models = mockModels();
    const ai = createAi(models, { meter });
    const speech = await ai.generateSpeech({ text: "A sentence of some length to say." });
    const seconds = wavSeconds(speech.audio)!;
    expect(seconds).toBeGreaterThan(0);
    expect(calls[0]!.settled?.outputTokens).toBe(Math.ceil(seconds * 25));
  });

  test("speech is estimated from the turns' text, not the JSON around it", () => {
    const options = {
      google: {
        turns: [
          { text: "Hello", speechMetadata: { speaker: "host", style: "x".repeat(500) } },
          { text: "there", speechMetadata: { speaker: "guest", style: "y".repeat(500) } },
        ],
        multiSpeakerVoiceConfig: { speakerVoiceConfigs: [] },
      },
    };
    expect(spokenChars(options)).toBe(10);
    expect(spokenChars(undefined)).toBe(0);
  });

  test("wavSeconds reads the byte rate; not a WAV: undefined", () => {
    const wav = pcmToWav(new Uint8Array(48_000), {
      sampleRate: 24_000,
      channels: 1,
      bitsPerSample: 16,
    });
    expect(wavSeconds(wav)).toBeCloseTo(1, 5);
    expect(wavSeconds(new Uint8Array(100))).toBeUndefined();
  });
});
