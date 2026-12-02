import "server-only";

import {
  APICallError,
  RetryError,
  wrapEmbeddingModel,
  wrapImageModel,
  wrapLanguageModel,
  type EmbeddingModel,
  type EmbeddingModelMiddleware,
  type ImageModel,
  type ImageModelMiddleware,
  type LanguageModel,
  type LanguageModelMiddleware,
  type SpeechModel,
} from "ai";

import { findLimitError } from "@/lib/usage/errors";
import type { ResolvedScope } from "@/lib/usage/scope";
import { metered, type Meter } from "@/lib/usage/meter";
import {
  AUDIO_INPUT_BYTES_PER_SECOND,
  AUDIO_INPUT_TOKENS_PER_SECOND,
  AUDIO_TOKENS_PER_SECOND,
  tokenCost,
  VIDEO_TOKENS_PER_SECOND,
} from "@/lib/usage/prices";
import type { Settlement } from "@/lib/usage/budget";

import { IMAGE_PRICE_USD } from "./image";
import type { Models } from "./types";

// Every model the app calls is wrapped here (createAi in ./index.ts does it), at the
// lowest level the AI SDK has: the provider call itself (doGenerate, doStream, doEmbed).
// So each step of a multi-step answer, each retry the SDK makes and each batch of
// embeddings reserves its own estimate before it goes out and settles with its own usage,
// whichever SDK function made it, and nothing that goes through a model of `Models` can
// skip the budget. The chat reserves per step, not per answer: a step's input (the
// conversation plus the passages found so far) is known only when the step starts, and an
// answer that stops after one search shouldn't hold four steps' estimates.

type LanguageModelV4 = Parameters<
  NonNullable<LanguageModelMiddleware["wrapGenerate"]>
>[0]["model"];
type CallOptions = Parameters<
  NonNullable<LanguageModelMiddleware["wrapGenerate"]>
>[0]["params"];
type GenerateResult = Awaited<ReturnType<LanguageModelV4["doGenerate"]>>;
type StreamResult = Awaited<ReturnType<LanguageModelV4["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer P> ? P : never;
type Usage = GenerateResult["usage"];
type EmbeddingModelV4 = Parameters<
  NonNullable<EmbeddingModelMiddleware["wrapEmbed"]>
>[0]["model"];
type ImageModelV4 = Parameters<
  NonNullable<ImageModelMiddleware["wrapGenerate"]>
>[0]["model"];
type SpeechModelV4 = Extract<SpeechModel, { specificationVersion: "v4" }>;
type SpeechResult = Awaited<ReturnType<SpeechModelV4["doGenerate"]>>;

// Estimates. Tokens of text: about 4 characters each in English; 3 here, for German, code
// and JSON, so the estimate errs high.
const CHARS_PER_TOKEN = 3;
// An image in a prompt (Gemini 3: 1,120 tokens at high resolution), with room.
const IMAGE_TOKENS = 1500;
// A call without maxOutputTokens: most write far less (a summary, a script), and the
// settled cost is the real one; the estimate only has to keep concurrent calls in bounds.
export const DEFAULT_OUTPUT_TOKENS = 16_384;
// Speech: characters of transcript per second of audio, low (slow speech) so the estimate
// errs high.
const CHARS_PER_SECOND = 10;

function textTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function jsonLength(value: unknown): number {
  if (value === undefined) return 0;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

type FilePart = Extract<
  CallOptions["prompt"][number]["content"][number],
  { type: "file" }
>;

// A file's bytes (base64 counts three bytes per four characters).
function fileBytes(data: FilePart["data"]): number {
  if (data.type !== "data") return 0;
  if (typeof data.data !== "string") return data.data.byteLength;
  const padding = data.data.endsWith("==") ? 2 : data.data.endsWith("=") ? 1 : 0;
  return Math.floor(((data.data.length - padding) * 3) / 4);
}

// A file that isn't an image or audio (none is sent today): its bytes or text as
// characters.
function fileChars(data: FilePart["data"]): number {
  switch (data.type) {
    case "data":
      return typeof data.data === "string" ? data.data.length : data.data.byteLength;
    case "text":
      return data.text.length;
    default:
      return 0;
  }
}

// A video by its URL that the call doesn't clip (ours always do: the part's
// `videoMetadata.endOffset`, src/lib/ai/index.ts' readVideo): its length is unknown, the
// estimate takes this many seconds.
export const UNCLIPPED_VIDEO_SECONDS = 4 * 60 * 60;

// Gemini's clip offsets as the provider takes them: seconds with an "s" ("90s", "1.5s").
function offsetSeconds(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(\d+(?:\.\d+)?)s$/.exec(value);
  return match ? Number(match[1]) : undefined;
}

/**
 * The input tokens of a video Gemini fetches by its URL (a YouTube video): the seconds of
 * its clip (the whole video's are unknown), its audio only at Gemini's documented audio
 * rate when the part asks for the audio layer alone, with its frames otherwise.
 */
export function videoTokens(part: Pick<FilePart, "providerOptions">): number {
  const metadata = (
    part.providerOptions?.google as
      | {
          videoMetadata?: {
            startOffset?: unknown;
            endOffset?: unknown;
            contentLayers?: unknown;
          };
        }
      | undefined
  )?.videoMetadata;
  const start = offsetSeconds(metadata?.startOffset) ?? 0;
  const end = offsetSeconds(metadata?.endOffset);
  const seconds = end === undefined ? UNCLIPPED_VIDEO_SECONDS : Math.max(0, end - start);
  const layers = metadata?.contentLayers;
  const audioOnly =
    Array.isArray(layers) &&
    layers.length > 0 &&
    layers.every((layer) => layer === "AUDIO");
  const perSecond = audioOnly ? AUDIO_INPUT_TOKENS_PER_SECOND : VIDEO_TOKENS_PER_SECOND;
  return Math.ceil(seconds * perSecond);
}

// The prompt's input tokens, roughly: its text, tool calls and results as JSON, a fixed
// count per image (a file's bytes, base64 or not, say nothing about its tokens), audio by
// its length, a video by its URL by its clip's length.
export function estimateInputTokens(params: CallOptions): number {
  let chars = jsonLength(params.tools) + jsonLength(params.responseFormat);
  let images = 0;
  let audio = 0;
  let video = 0;
  for (const message of params.prompt) {
    if (typeof message.content === "string") {
      chars += message.content.length;
      continue;
    }
    for (const part of message.content) {
      if (part.type === "file") {
        if (part.mediaType.startsWith("image/")) images++;
        else if (part.mediaType.startsWith("video/") && part.data.type === "url") {
          video += videoTokens(part);
        } else if (part.mediaType.startsWith("audio/")) {
          const seconds = fileBytes(part.data) / AUDIO_INPUT_BYTES_PER_SECOND;
          audio += Math.ceil(seconds * AUDIO_INPUT_TOKENS_PER_SECOND);
        } else chars += fileChars(part.data);
      } else if (part.type === "text" || part.type === "reasoning") {
        chars += part.text.length;
      } else {
        chars += jsonLength(part);
      }
    }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS + audio + video;
}

// OpenRouter's web plugin (searchWeb in ./index.ts): Parallel's fee, $0.001 a request for
// up to 10 results and $0.001 for each further one, and the results it puts into the
// prompt, which the call's own prompt doesn't show (measured: about 2,600 tokens for 10).
export const WEB_SEARCH_FEE_USD = 0.001;
const WEB_SEARCH_FREE_RESULTS = 10;
const WEB_SEARCH_RESULT_TOKENS = 1000;

export function webSearchFee(params: Pick<CallOptions, "providerOptions">): {
  fee: number;
  resultTokens: number;
} {
  const plugins = (
    params.providerOptions?.openrouter as { plugins?: unknown } | undefined
  )?.plugins;
  const web = Array.isArray(plugins)
    ? (plugins.find((plugin) => (plugin as { id?: unknown } | null)?.id === "web") as
        { max_results?: unknown } | undefined)
    : undefined;
  if (!web) return { fee: 0, resultTokens: 0 };
  const results =
    typeof web.max_results === "number" && web.max_results > 0 ? web.max_results : 5;
  const extra = Math.max(0, results - WEB_SEARCH_FREE_RESULTS);
  return {
    fee: WEB_SEARCH_FEE_USD * (1 + extra),
    resultTokens: results * WEB_SEARCH_RESULT_TOKENS,
  };
}

export function estimateLanguageCost(modelId: string, params: CallOptions): number {
  const search = webSearchFee(params);
  return (
    tokenCost(modelId, {
      inputTokens: estimateInputTokens(params) + search.resultTokens,
      outputTokens: params.maxOutputTokens ?? DEFAULT_OUTPUT_TOKENS,
    }) + search.fee
  );
}

// OpenRouter's own figure, in its metadata, when it gave one (the real price, with its
// fee and the upstream's caching).
function openRouterCost(metadata: unknown): number | undefined {
  const cost = (metadata as { openrouter?: { usage?: { cost?: unknown } } } | undefined)
    ?.openrouter?.usage?.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0
    ? cost
    : undefined;
}

// `fee`: what the call cost besides its tokens (a web search), when OpenRouter reports no
// cost of its own (which includes it).
export function languageSettlement(
  modelId: string,
  usage: Usage | undefined,
  metadata: unknown,
  estimate: number,
  fee = 0,
): Settlement {
  const inputTokens = usage?.inputTokens.total;
  const output = usage?.outputTokens;
  const outputTokens =
    output?.total ??
    (output?.text === undefined && output?.reasoning === undefined
      ? undefined
      : (output.text ?? 0) + (output.reasoning ?? 0));
  const reported = openRouterCost(metadata);
  if (reported !== undefined) return { cost: reported, inputTokens, outputTokens };
  // No usage at all: what it may have cost.
  if (inputTokens === undefined && outputTokens === undefined) return { cost: estimate };
  return {
    cost: tokenCost(modelId, { inputTokens, outputTokens }) + fee,
    inputTokens,
    outputTokens,
  };
}

// A provider that answered with an error status didn't bill the call (a 429, a refused
// key). Anything else (an abort, a dropped connection, a stream cut short) may have cost
// what it was estimated at: counted so.
// OpenRouter answers some errors with 200 and the real status in the body's `code` (the
// provider throws them with statusCode 200): unbilled too (review 6.1 #5).
export function failedSettlement(error: unknown, estimate: number): Settlement {
  if (APICallError.isInstance(error)) {
    const status =
      (error.statusCode ?? 0) >= 400 ? error.statusCode : bodyCode(error.data);
    if (status !== undefined && status >= 400) return { cost: 0 };
  }
  return { cost: estimate };
}

/**
 * Whether a failed call cost nothing: the budget refused it before it went out, or the
 * provider answered with an error status (failedSettlement's rule). What's counted for
 * the work (a recording's minutes) is given back for such a call, and kept for one that
 * may have been billed.
 */
export function unbilled(error: unknown): boolean {
  // The SDK's retries: unbilled only if every attempt was (review: a dropped connection
  // before a refusal may have been billed).
  if (RetryError.isInstance(error))
    return error.errors.every((attempt) => unbilled(attempt));
  if (findLimitError(error)) return true;
  return failedSettlement(error, 1).cost === 0;
}

function bodyCode(data: unknown): number | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { code, error } = data as { code?: unknown; error?: unknown };
  if (typeof code === "number" && Number.isInteger(code)) return code;
  return code === undefined ? bodyCode(error) : undefined;
}

type Scope = () => Promise<ResolvedScope>;

function languageMiddleware(meter: Meter, scope: Scope): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    async wrapGenerate({ doGenerate, params, model }) {
      const estimate = estimateLanguageCost(model.modelId, params);
      const { fee } = webSearchFee(params);
      return metered(
        meter,
        { model: model.modelId, estimate, scope },
        async () => doGenerate(),
        (result) =>
          languageSettlement(
            model.modelId,
            result.usage,
            result.providerMetadata,
            estimate,
            fee,
          ),
        (error) => failedSettlement(error, estimate),
      );
    },
    async wrapStream({ doStream, params, model }) {
      const estimate = estimateLanguageCost(model.modelId, params);
      const { fee } = webSearchFee(params);
      const handle = await meter.start({ model: model.modelId, estimate, scope });
      let result: StreamResult;
      try {
        result = await doStream();
      } catch (error) {
        await handle.settle(failedSettlement(error, estimate));
        throw error;
      }
      // Settled when the stream ends: with its finish part's usage, or, ended without one
      // (an error, a cancel), with the estimate.
      let finish: Extract<StreamPart, { type: "finish" }> | undefined;
      const end = () =>
        handle.settle(
          finish
            ? languageSettlement(
                model.modelId,
                finish.usage,
                finish.providerMetadata,
                estimate,
                fee,
              )
            : { cost: estimate },
        );
      const reader = result.stream.getReader();
      const stream = new ReadableStream<StreamPart>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              await end();
              controller.close();
              return;
            }
            if (value.type === "finish") finish = value;
            controller.enqueue(value);
          } catch (error) {
            await end();
            controller.error(error);
          }
        },
        async cancel(reason) {
          await end();
          await reader.cancel(reason);
        },
      });
      return { ...result, stream };
    },
  };
}

type EmbedResult = Awaited<ReturnType<EmbeddingModelV4["doEmbed"]>>;

// OpenRouter's billed cost when it reports one, else the tokens at the table's price
// (Gemini directly reports no usage for a single embedding: the estimate's count then).
export function embeddingSettlement(
  modelId: string,
  result: Pick<EmbedResult, "usage" | "providerMetadata">,
  estimatedTokens: number,
): Settlement {
  const inputTokens = result.usage?.tokens ?? estimatedTokens;
  const cost =
    openRouterCost(result.providerMetadata) ?? tokenCost(modelId, { inputTokens });
  return { cost, inputTokens };
}

function embeddingMiddleware(meter: Meter, scope: Scope): EmbeddingModelMiddleware {
  return {
    specificationVersion: "v4",
    async wrapEmbed({ doEmbed, params, model }) {
      const tokens = params.values.reduce(
        (sum: number, value: string) => sum + textTokens(value),
        0,
      );
      const estimate = tokenCost(model.modelId, { inputTokens: tokens });
      return metered(
        meter,
        { model: model.modelId, estimate, scope },
        async () => doEmbed(),
        (result) => embeddingSettlement(model.modelId, result, tokens),
        (error) => failedSettlement(error, estimate),
      );
    },
  };
}

// Images count per image (IMAGE_PRICE_USD, measured; OpenRouter's images endpoint
// reports tokens but no cost): reserved for as many as asked, settled for those that came.
function imageMiddleware(meter: Meter, scope: Scope): ImageModelMiddleware {
  return {
    specificationVersion: "v4",
    async wrapGenerate({ doGenerate, params, model }) {
      const estimate = Math.max(1, params.n) * IMAGE_PRICE_USD;
      return metered(
        meter,
        { model: model.modelId, estimate, scope },
        async () => doGenerate(),
        (result) => ({
          cost: result.images.length * IMAGE_PRICE_USD,
          units: result.images.length,
          inputTokens: result.usage?.inputTokens,
          outputTokens: result.usage?.outputTokens,
        }),
        (error) => failedSettlement(error, estimate),
      );
    },
  };
}

// A WAV's length in seconds, from its header's byte rate (Gemini's TTS answers in WAV);
// undefined for anything else.
export function wavSeconds(audio: Uint8Array): number | undefined {
  if (audio.byteLength < 44) return undefined;
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  const tag = (offset: number) =>
    String.fromCharCode(...audio.subarray(offset, offset + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return undefined;
  const byteRate = view.getUint32(28, true);
  if (byteRate === 0) return undefined;
  return (audio.byteLength - 44) / byteRate;
}

function base64Bytes(audio: string): Uint8Array {
  return Uint8Array.from(Buffer.from(audio, "base64"));
}

export function speechSettlement(
  modelId: string,
  result: SpeechResult,
  inputTokens: number,
  estimate: number,
): Settlement {
  // Gemini's usageMetadata, which the provider passes on.
  const usage = result.usage as
    { promptTokenCount?: unknown; candidatesTokenCount?: unknown } | undefined;
  const prompt =
    typeof usage?.promptTokenCount === "number" ? usage.promptTokenCount : undefined;
  const audio =
    typeof usage?.candidatesTokenCount === "number"
      ? usage.candidatesTokenCount
      : undefined;
  if (audio !== undefined) {
    const input = prompt ?? inputTokens;
    return {
      cost: tokenCost(modelId, { inputTokens: input, outputTokens: audio }),
      inputTokens: input,
      outputTokens: audio,
    };
  }
  const bytes =
    typeof result.audio === "string" ? base64Bytes(result.audio) : result.audio;
  const seconds = wavSeconds(bytes);
  if (seconds === undefined) return { cost: estimate, inputTokens };
  const outputTokens = Math.ceil(seconds * AUDIO_TOKENS_PER_SECOND);
  return {
    cost: tokenCost(modelId, { inputTokens, outputTokens }),
    inputTokens,
    outputTokens,
  };
}

// The characters of the turns' text in Gemini's speech options (`google.turns[].text`).
export function spokenChars(providerOptions: unknown): number {
  const turns = (providerOptions as { google?: { turns?: unknown } } | undefined)?.google
    ?.turns;
  if (!Array.isArray(turns)) return 0;
  return turns.reduce((sum: number, turn: unknown) => {
    const text = (turn as { text?: unknown } | null)?.text;
    return sum + (typeof text === "string" ? text.length : 0);
  }, 0);
}

function meterSpeech(model: SpeechModelV4, meter: Meter, scope: Scope): SpeechModelV4 {
  return {
    specificationVersion: "v4",
    provider: model.provider,
    modelId: model.modelId,
    async doGenerate(options) {
      // The transcript is in the text or in the turns of Gemini's options; the styles,
      // voices and JSON around them are input, not speech (review 6.1 #4).
      const chars = options.text.length + spokenChars(options.providerOptions);
      const inputTokens =
        textTokens(JSON.stringify(options.providerOptions ?? {})) +
        textTokens(options.text);
      const outputTokens = Math.ceil(
        (chars / CHARS_PER_SECOND) * AUDIO_TOKENS_PER_SECOND,
      );
      const estimate = tokenCost(model.modelId, { inputTokens, outputTokens });
      return metered(
        meter,
        { model: model.modelId, estimate, scope },
        async () => model.doGenerate(options),
        (result) => speechSettlement(model.modelId, result, inputTokens, estimate),
        (error) => failedSettlement(error, estimate),
      );
    },
  };
}

// Plain IDs would go to the AI SDK's global provider, around every wrapper.
function v4<T>(model: unknown, kind: string): T {
  const spec = (model as { specificationVersion?: unknown } | null)?.specificationVersion;
  if (typeof model !== "object" || spec !== "v4") {
    throw new Error(`The ${kind} model must be a v4 model object`);
  }
  return model as T;
}

// Wrapped where there's a model: a test may leave a role out (nothing can call it then).
function present<M, R>(model: M, wrap: (model: M) => R): R {
  return (model === undefined || model === null ? model : wrap(model)) as R;
}

/**
 * The models, each call reserved and settled through `meter` for `scope` (the caller's,
 * captured when the helper in ./index.ts was called).
 */
export function meterModels(models: Models, meter: Meter, scope: Scope): Models {
  const language = (model: LanguageModel) =>
    present(model, (found) =>
      wrapLanguageModel({
        model: v4<LanguageModelV4>(found, "language"),
        middleware: languageMiddleware(meter, scope),
      }),
    );
  return {
    language: {
      chat: language(models.language.chat),
      generate: language(models.language.generate),
      fast: language(models.language.fast),
    },
    video: language(models.video),
    embedding: present(models.embedding, (found: EmbeddingModel) =>
      wrapEmbeddingModel({
        model: v4<EmbeddingModelV4>(found, "embedding"),
        middleware: embeddingMiddleware(meter, scope),
      }),
    ),
    speech: present(models.speech, (found: SpeechModel) =>
      meterSpeech(v4<SpeechModelV4>(found, "speech"), meter, scope),
    ),
    image: present(models.image, (found: ImageModel) =>
      wrapImageModel({
        model: v4<ImageModelV4>(found, "image"),
        middleware: imageMiddleware(meter, scope),
      }),
    ),
  };
}
