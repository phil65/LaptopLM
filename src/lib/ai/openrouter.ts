import "server-only";

import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import {
  APICallError,
  wrapEmbeddingModel,
  wrapLanguageModel,
  type EmbeddingModel,
  type EmbeddingModelMiddleware,
  type ImageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";

import { EMBEDDING_DIMENSIONS } from "@/lib/db/schema";
import type { AiEnv } from "@/lib/env";

import type { Role } from "./types";

// The language models through OpenRouter (LANGUAGE_PROVIDER=openrouter): the same Gemini
// models, by OpenRouter's names.

// What OpenRouter is told about us: the app's name (its dashboard groups the calls by
// it), nothing about the user. No HTTP-Referer: the server's URL isn't needed there.
const APP_NAME = "LaptopLM";

// The model IDs are Gemini's (env.ts); OpenRouter names them by vendor. An ID that
// already names one (`anthropic/…`) is taken as it is.
export function openRouterModelId(id: string): string {
  return id.includes("/") ? id : `google/${id}`;
}

type Prompt = Parameters<
  NonNullable<LanguageModelMiddleware["transformParams"]>
>[0]["params"]["prompt"];
type ToolResultOutput = Extract<
  Prompt[number]["content"][number],
  { type: "tool-result" }
>["output"];

// OpenRouter hands a tool's text result to Gemini as JSON when it finds a JSON object in
// it, and then sends only that object: a search result, whose first line is
// `{"passages":[1,2]}`, reached the model as just that line (the passages' tokens
// missing from the prompt's count, the answer made up; measured, review
// 2026-12-02-openrouter). Any `{…}` in a passage's text does the same. A result that is
// JSON as a whole arrives whole, so text results go as `{ "result": text }`.
export function asJsonOutput(output: ToolResultOutput): ToolResultOutput {
  switch (output.type) {
    case "text":
      return { type: "json", value: { result: output.value } };
    case "error-text":
      return { type: "error-json", value: { error: output.value } };
    case "content": {
      const texts = output.value.flatMap((part) =>
        part.type === "text" ? [part.text] : [],
      );
      if (texts.length !== output.value.length) return output;
      return { type: "json", value: { result: texts.join("\n\n") } };
    }
    default:
      return output;
  }
}

export const jsonToolResults: LanguageModelMiddleware = {
  specificationVersion: "v4",
  transformParams: async ({ params }) => ({
    ...params,
    prompt: params.prompt.map((message) =>
      message.role === "tool"
        ? {
            ...message,
            content: message.content.map((part) =>
              part.type === "tool-result"
                ? { ...part, output: asJsonOutput(part.output) }
                : part,
            ),
          }
        : message,
    ),
  }),
};

function openRouter(env: AiEnv, options: { fetch?: typeof fetch }) {
  return createOpenRouter({
    // Explicitly: the SDK would otherwise read OPENROUTER_API_KEY itself, unvalidated.
    apiKey: env.OPENROUTER_API_KEY,
    appName: APP_NAME,
    // The OpenRouter API itself (not a compatible proxy): streams then report usage.
    compatibility: "strict",
    fetch: options.fetch,
  });
}

// The image model through OpenRouter's images endpoint (`/images`, the AI SDK's
// generateImage; measured 2026-12-02): the image comes back as base64, checked by
// ./image.ts. OpenRouter's own fallbacks stay on: they are other hosts of the same model
// (Google AI Studio, Vertex), at its price.
export function openRouterImageModel(
  env: AiEnv,
  options: { fetch?: typeof fetch } = {},
): ImageModel {
  return openRouter(env, options).imageModel(openRouterModelId(env.MODEL_IMAGE));
}

// OpenRouter passes a batch to Gemini's batchEmbedContents, which takes at most 100 inputs
// (measured: 101 is refused with a 400). The provider names no limit, and embedMany
// would then send every chunk of an upload in one request.
export const OPENROUTER_EMBEDDINGS_PER_CALL = 100;

type EmbedResult = Awaited<
  ReturnType<Parameters<NonNullable<EmbeddingModelMiddleware["wrapEmbed"]>>[0]["doEmbed"]>
>;

// The vectors in the inputs' order: the provider takes the answer's order, the API's
// `index` says which input each one is for (review 2026-12-02-embeddings-openrouter #2).
// An answer whose indexes aren't each input's once stays as it is (the count is checked
// by the SDK).
export function inInputOrder(result: EmbedResult): EmbedResult {
  const data = (result.response?.body as { data?: { index?: unknown }[] } | undefined)
    ?.data;
  const count = result.embeddings.length;
  if (!Array.isArray(data) || data.length !== count) return result;
  const ordered: (number[] | undefined)[] = Array.from({ length: count });
  for (const [at, item] of data.entries()) {
    const index = item?.index;
    if (typeof index !== "number" || !Number.isInteger(index)) return result;
    if (index < 0 || index >= count || ordered[index] !== undefined) return result;
    ordered[index] = result.embeddings[at];
  }
  return { ...result, embeddings: ordered as number[][] };
}

// OpenRouter answers some errors with 200 and `{ error: { code, message } }`. The chat
// model throws those with the envelope in `data`, where the budget (./metered.ts) and the
// jobs (src/lib/ingest/model-failure.ts) read the real status; the embedding model fails
// on its schema instead ("Invalid JSON response", no `data`): given the same shape here
// (review 2026-12-02-embeddings-openrouter #3).
export function withErrorData(error: unknown): unknown {
  if (!APICallError.isInstance(error) || error.data !== undefined) return error;
  if (error.statusCode !== 200 || !error.responseBody) return error;
  let body: unknown;
  try {
    body = JSON.parse(error.responseBody);
  } catch {
    return error;
  }
  const envelope = (body as { error?: unknown } | null)?.error;
  if (typeof envelope !== "object" || envelope === null) return error;
  const { message } = envelope as { message?: unknown };
  return new APICallError({
    message: typeof message === "string" ? message : error.message,
    url: error.url,
    requestBodyValues: error.requestBodyValues,
    statusCode: error.statusCode,
    responseHeaders: error.responseHeaders,
    responseBody: error.responseBody,
    cause: error,
    data: envelope,
  });
}

// The embedding model through OpenRouter (EMBEDDING_PROVIDER): gemini-embedding-2 as
// google/gemini-embedding-2, served by Google (AI Studio or Vertex). The provider ignores
// the AI SDK's `dimensions` and provider options: the size goes in the request body
// (`dimensions`, honoured: measured 2026-12-02), and Gemini's task types have no field
// (gemini-embedding-2 ignores them: src/lib/ai/index.ts). The answer's usage carries the billed cost,
// which the budget settles with (./metered.ts).
export function openRouterEmbeddingModel(
  env: AiEnv,
  options: { fetch?: typeof fetch } = {},
): EmbeddingModel {
  return wrapEmbeddingModel({
    model: openRouter(env, options).textEmbeddingModel(
      openRouterModelId(env.MODEL_EMBEDDING),
      { extraBody: { dimensions: EMBEDDING_DIMENSIONS } },
    ),
    middleware: {
      specificationVersion: "v4",
      overrideMaxEmbeddingsPerCall: () => OPENROUTER_EMBEDDINGS_PER_CALL,
      async wrapEmbed({ doEmbed }) {
        try {
          return inInputOrder(await doEmbed());
        } catch (error) {
          throw withErrorData(error);
        }
      },
    },
  });
}

export function openRouterModels(
  env: AiEnv,
  options: { fetch?: typeof fetch } = {},
): Record<Role, LanguageModel> {
  const openrouter = openRouter(env, options);
  // Reasoning tokens count against max_tokens (measured): low effort for Gemini, so a
  // 2,048-token answer isn't spent on thinking (0 reasoning tokens measured at low). Not
  // excluded: Gemini's thought signatures travel in the reasoning details, and its step
  // after a tool call needs them. Another vendor's model gets its own default: `low`
  // means a fixed thinking budget elsewhere (Anthropic: 1,024 tokens, more than some
  // calls' max_tokens).
  const model = (id: string) => {
    const name = openRouterModelId(id);
    return wrapLanguageModel({
      model: openrouter.chat(name, {
        ...(name.startsWith("google/") && { reasoning: { effort: "low" as const } }),
        // The call's billed cost in its usage, which the budget settles with
        // (src/lib/ai/metered.ts; review 6.1 #6).
        usage: { include: true },
      }),
      middleware: jsonToolResults,
    });
  };
  return {
    chat: model(env.MODEL_CHAT),
    generate: model(env.MODEL_GENERATE),
    fast: model(env.MODEL_FAST),
  };
}
