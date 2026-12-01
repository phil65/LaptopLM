import "server-only";

import { simulateReadableStream, type JSONSchema7 } from "ai";
import { MockEmbeddingModelV4, MockLanguageModelV4 } from "ai/test";

import { EMBEDDING_DIMENSIONS } from "@/lib/db/schema";

import type { Models } from "./types";

// The AI SDK's mock models with deterministic output (AI_MOCK=1): E2E runs and local work
// without a key. The same input always gives the same output, so tests can assert on it.

type CallOptions = Parameters<MockLanguageModelV4["doGenerate"]>[0];
type GenerateResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

const USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 0, text: 0, reasoning: undefined },
} satisfies GenerateResult["usage"];

const MAX_ARRAY_ITEMS = 3;

function mockString(schema: JSONSchema7, label: string): string {
  if (schema.format === "email") return "mock@example.invalid";
  if (schema.format === "uri" || schema.format === "url")
    return "https://example.invalid/";
  if (schema.format === "date") return "2026-01-01";
  if (schema.format === "date-time") return "2026-01-01T00:00:00Z";
  if (schema.format === "uuid") return "00000000-0000-4000-8000-000000000000";
  let text = `Mock ${label}`;
  if (schema.minLength !== undefined) text = text.padEnd(schema.minLength, ".");
  if (schema.maxLength !== undefined) text = text.slice(0, schema.maxLength);
  return text;
}

// The bounds as Zod writes them (draft 7 and later: exclusive bounds are numbers).
function bound(inclusive: number | undefined, exclusive: unknown) {
  if (
    typeof exclusive === "number" &&
    (inclusive === undefined || exclusive >= inclusive)
  ) {
    return { value: exclusive, exclusive: true };
  }
  return inclusive === undefined ? undefined : { value: inclusive, exclusive: false };
}

// 0 if the bounds allow it, else the lowest value they allow (just above an exclusive
// one: + 1 for integers, halfway to the upper bound or + 1 for numbers), else the
// highest.
function mockNumber(schema: JSONSchema7, integer: boolean): number {
  const low = bound(schema.minimum, schema.exclusiveMinimum);
  const high = bound(schema.maximum, schema.exclusiveMaximum);
  const aboveLow = (value: number) =>
    !low || (low.exclusive ? value > low.value : value >= low.value);
  const belowHigh = (value: number) =>
    !high || (high.exclusive ? value < high.value : value <= high.value);
  if (aboveLow(0) && belowHigh(0)) return 0;
  if (low && !aboveLow(0)) {
    if (integer) return low.exclusive ? Math.floor(low.value) + 1 : Math.ceil(low.value);
    if (!low.exclusive) return low.value;
    return high ? (low.value + high.value) / 2 : low.value + 1;
  }
  // Only the upper bound is below 0.
  const top = high!;
  if (integer) return top.exclusive ? Math.ceil(top.value) - 1 : Math.floor(top.value);
  return top.exclusive ? top.value - 1 : top.value;
}

// A value that fits the JSON schema Output.object() sends: the smallest one that
// satisfies its bounds, with readable strings ("Mock summary", "Mock topics 2").
export function mockValue(schema: JSONSchema7 | boolean, label = "value"): unknown {
  if (typeof schema === "boolean") return null;
  if (schema.const !== undefined) return schema.const;
  if (schema.enum?.length) return schema.enum[0];
  const variant = schema.anyOf?.[0] ?? schema.oneOf?.[0];
  if (variant !== undefined) return mockValue(variant, label);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "object": {
      const properties = schema.properties ?? {};
      return Object.fromEntries(
        Object.entries(properties).map(([key, value]) => [key, mockValue(value, key)]),
      );
    }
    case "array": {
      const count = Math.min(
        Math.max(schema.minItems ?? MAX_ARRAY_ITEMS, 1),
        schema.maxItems ?? Number.POSITIVE_INFINITY,
      );
      const items = Array.isArray(schema.items) ? schema.items[0] : schema.items;
      return Array.from({ length: count }, (_, index) =>
        items === undefined ? null : mockValue(items, `${label} ${index + 1}`),
      );
    }
    case "string":
      return mockString(schema, label);
    case "integer":
      return mockNumber(schema, true);
    case "number":
      return mockNumber(schema, false);
    case "boolean":
      return false;
    default:
      return null;
  }
}

function responseText(options: CallOptions, modelId: string): string {
  const format = options.responseFormat;
  if (format?.type === "json") {
    return JSON.stringify(format.schema ? mockValue(format.schema) : {});
  }
  return `Mock response from ${modelId}.`;
}

function languageModel(modelId: string): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    provider: "mock",
    modelId,
    doGenerate: async (options) => ({
      content: [{ type: "text", text: responseText(options, modelId) }],
      finishReason: { unified: "stop", raw: undefined },
      usage: USAGE,
      warnings: [],
    }),
    doStream: async (options) => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "text-start", id: "text-1" },
          { type: "text-delta", id: "text-1", delta: responseText(options, modelId) },
          { type: "text-end", id: "text-1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage: USAGE,
          },
        ],
      }),
    }),
  });
}

// FNV-1a: a stable hash, the same in every process.
function hash(text: string): number {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }
  return value >>> 0;
}

// A hashed bag of words, normalized: texts that share words are close, so a search over
// mock embeddings still finds the chunk that contains the query's words.
export function mockEmbedding(text: string): number[] {
  const vector: number[] = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0);
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const word of words) {
    const slot = hash(word) % EMBEDDING_DIMENSIONS;
    vector[slot] = (vector[slot] ?? 0) + 1;
  }
  // Never the zero vector: its cosine distance is undefined (NaN in pgvector).
  if (words.length === 0) vector[0] = 1;
  const norm = Math.hypot(...vector);
  return vector.map((value) => value / norm);
}

export function mockModels(): Models {
  return {
    language: {
      chat: languageModel("mock-chat"),
      generate: languageModel("mock-generate"),
      fast: languageModel("mock-fast"),
    },
    embedding: new MockEmbeddingModelV4({
      provider: "mock",
      modelId: "mock-embedding",
      // As Google's: batching works the same with and without the mock.
      maxEmbeddingsPerCall: 100,
      doEmbed: async ({ values }) => ({
        embeddings: values.map((value) => mockEmbedding(value)),
        warnings: [],
      }),
    }),
  };
}
