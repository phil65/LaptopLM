import "server-only";

import { createGoogle, type GoogleSpeechModelOptions } from "@ai-sdk/google";
import {
  embed,
  embedMany,
  generateImage as sdkGenerateImage,
  generateSpeech as sdkGenerateSpeech,
  generateText as sdkGenerateText,
  NoObjectGeneratedError,
  Output,
  streamText as sdkStreamText,
  type LanguageModel,
  type ModelMessage,
  type PrepareStepFunction,
  type StopCondition,
  type StreamTextOnErrorCallback,
  type ToolSet,
} from "ai";
import type { z } from "zod";

import { EMBEDDING_DIMENSIONS } from "@/lib/db/schema";
import { aiEnv, observabilityEnv, type AiEnv } from "@/lib/env";
import { tracesModelCalls } from "@/lib/observability";
import { isVideoId, youtubeWatchUrl } from "@/lib/youtube";
import { dbMeter, type Meter } from "@/lib/usage/meter";
import { bindScope, captureScope, currentTrace } from "@/lib/usage/scope";

import { checkImage, InvalidImageError, type ImageInfo } from "./image";
import { meterModels } from "./metered";
import { mockModels } from "./mock";
import {
  openRouterEmbeddingModel,
  openRouterImageModel,
  openRouterModels,
} from "./openrouter";
import { callTelemetry, speechTelemetry, type TelemetrySettings } from "./telemetry";
import type { Models, Role } from "./types";

export type { Models, Role } from "./types";
export { openRouterModelId } from "./openrouter";
export { unbilled } from "./metered";

// Every model call goes through this module, and every call it makes is metered
// (./metered.ts): reserved against the daily budget before it goes out, settled with its
// usage after (src/lib/usage). createAi meters whatever models it's given; nothing it
// returns hands out an unmetered model. A test (src/lib/usage/bypass.test.ts) checks that
// no other module calls a model past it.

// Optional `fetch`: the tests check the requests without a network.
export function createModels(env: AiEnv, options: { fetch?: typeof fetch } = {}): Models {
  if (env.AI_MOCK) return mockModels();
  // The keys are passed explicitly: the SDKs would otherwise read their own variables
  // (GOOGLE_GENERATIVE_AI_API_KEY, OPENROUTER_API_KEY) unvalidated.
  const google = createGoogle({ apiKey: env.GEMINI_API_KEY, fetch: options.fetch });
  // The same embedding model from either provider: the stored vectors are
  // gemini-embedding-2's, a query must be embedded by the same model.
  const embedding =
    (env.EMBEDDING_PROVIDER ?? env.LANGUAGE_PROVIDER) === "openrouter"
      ? openRouterEmbeddingModel(env, options)
      : google.embeddingModel(env.MODEL_EMBEDDING);
  // Speech stays on Gemini with either provider, and so does reading a YouTube video.
  const speech = google.speech(env.MODEL_SPEECH);
  const video = google(env.MODEL_VIDEO);
  const image =
    (env.IMAGE_PROVIDER ?? env.LANGUAGE_PROVIDER) === "openrouter"
      ? openRouterImageModel(env, options)
      : google.image(env.MODEL_IMAGE);
  if (env.LANGUAGE_PROVIDER === "google") {
    return {
      language: {
        chat: google(env.MODEL_CHAT),
        generate: google(env.MODEL_GENERATE),
        fast: google(env.MODEL_FAST),
      },
      video,
      embedding,
      speech,
      image,
    };
  }
  return { language: openRouterModels(env, options), video, embedding, speech, image };
}

type Signal = { abortSignal?: AbortSignal };

export type GenerateOptions = Signal & {
  model: Role;
  // AI SDK 7's name for the system prompt.
  instructions?: string;
  prompt: string | ModelMessage[];
  maxOutputTokens?: number;
  temperature?: number;
};

export type GenerateObjectOptions<T> = GenerateOptions & {
  schema: z.ZodType<T>;
  name?: string;
};

// A model call over a web search's results (task "Discover sources"): OpenRouter's web
// plugin searches for the prompt's last user message and hands the results to the model,
// which answers in JSON for the schema. `maxResults`: the search results it gets.
export type WebSearchOptions<T> = GenerateObjectOptions<T> & { maxResults: number };

// A page the search found (the answer's url_citation annotations): what the search engine
// returned, not what the model wrote.
export type FoundPage = { url: string; title: string };

export type WebSearchResult<T> = { output: T; found: FoundPage[] };

// Web search goes through OpenRouter's plugin; Gemini directly (LANGUAGE_PROVIDER=google)
// would need its grounding tool, at about 14 times the price: not built.
export class WebSearchUnavailableError extends Error {
  constructor() {
    super("Web search needs LANGUAGE_PROVIDER=openrouter (or AI_MOCK)");
    this.name = "WebSearchUnavailableError";
  }
}

// OpenRouter's web plugin with Parallel's "turbo" search: $0.001 a request for up to 10
// results, the cheapest engine (Exa $0.007, Perplexity $0.005, Gemini's own grounding
// $0.014; OpenRouter's docs, 2026-12-02). Measured: about 3 s, $0.0038 with
// gemini-3.5-flash-lite reading the results (docs/reviews/2026-12-02-discover-sources.md).
export function webSearchPlugin(maxResults: number) {
  return { id: "web", engine: "parallel", mode: "turbo", max_results: maxResults };
}

function searchesWeb(model: LanguageModel): boolean {
  if (typeof model !== "object") return false;
  return model.provider.startsWith("openrouter") || model.provider === "mock";
}

// What the chat route sets; the model is always the chat role's.
export type StreamChatOptions<TOOLS extends ToolSet> = {
  instructions: string;
  messages: ModelMessage[];
  tools: TOOLS;
  // Named types, not indexed from streamText's options: next build's TypeScript resolves
  // those to an intersection nothing is assignable to. NoInfer: the tools are inferred
  // from `tools` alone (isStepCount's condition is typed for any tools).
  prepareStep?: PrepareStepFunction<NoInfer<TOOLS>>;
  stopWhen?: StopCondition<NoInfer<TOOLS>> | StopCondition<NoInfer<TOOLS>>[];
  maxOutputTokens?: number;
  abortSignal?: AbortSignal;
  // Without it the SDK logs every stream error itself; the chat route logs its own way.
  onError?: StreamTextOnErrorCallback;
};

// A studio report: plain text, streamed, no tools.
export type StreamGenerateOptions = {
  model: Role;
  instructions: string;
  prompt: string;
  maxOutputTokens?: number;
  abortSignal?: AbortSignal;
  // Without it the SDK logs every stream error itself; the caller logs its own way.
  onError?: StreamTextOnErrorCallback;
};

// A public YouTube video, read by Gemini from its URL (models.video): Gemini fetches it
// itself, nothing of it passes through us. Only the video's ID is taken, checked, and made
// into its watch URL here: no other URL reaches the model (the AI SDK would download one
// it doesn't pass on as a URL). Clipped to `startSeconds`..`endSeconds` (billed for that
// alone, and what the estimate counts), its audio only, at low resolution.
export type VideoOptions = Signal & {
  videoId: string;
  startSeconds?: number;
  endSeconds: number;
  instructions: string;
  prompt: string;
  maxOutputTokens: number;
  temperature?: number;
};

export type VideoObjectOptions<T> = VideoOptions & {
  schema: z.ZodType<T>;
  name?: string;
};

/**
 * Gemini stopped reading a video for its content filter: `reason` is Gemini's own
 * finish reason. RECITATION (the answer would repeat text it may not: a transcript of a
 * well-known video, measured on 2026-12-02 with 28,145 tokens in and none out, at random)
 * can pass in other words; SAFETY, PROHIBITED_CONTENT, BLOCKLIST, SPII don't.
 */
export class VideoRefusedError extends Error {
  constructor(
    readonly reason: string | undefined,
    options?: ErrorOptions,
  ) {
    super(`Gemini stopped reading the video (${reason ?? "content filter"})`, options);
    this.name = "VideoRefusedError";
  }

  get recitation(): boolean {
    return this.reason === "RECITATION";
  }
}

// `videoTokens`: what Gemini billed for the video (its usage's VIDEO and AUDIO tokens),
// when it said.
export type VideoAnswer<T> = { output: T; videoTokens: number | undefined };

// Gemini's clip offsets: whole seconds as the provider takes them.
function offset(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(
      `A video offset must be a finite number of seconds, got ${seconds}`,
    );
  }
  return `${Math.ceil(seconds)}s`;
}

function videoPrompt(options: VideoOptions): ModelMessage[] {
  if (!isVideoId(options.videoId)) {
    throw new Error(
      `Not a YouTube video ID: ${JSON.stringify(options.videoId.slice(0, 40))}`,
    );
  }
  return [
    {
      role: "user",
      content: [
        { type: "text", text: options.prompt },
        {
          type: "file",
          mediaType: "video/mp4",
          data: new URL(youtubeWatchUrl(options.videoId)),
          providerOptions: {
            google: {
              mediaResolution: { level: "MEDIA_RESOLUTION_LOW" },
              videoMetadata: {
                ...(options.startSeconds
                  ? { startOffset: offset(options.startSeconds) }
                  : {}),
                endOffset: offset(options.endSeconds),
                contentLayers: ["AUDIO"],
              },
            },
          },
        },
      ],
    },
  ];
}

// The video's tokens in Gemini's usage (its prompt's details by modality).
export function videoTokensOf(metadata: unknown): number | undefined {
  const details = (
    metadata as
      { google?: { usageMetadata?: { promptTokensDetails?: unknown } } } | undefined
  )?.google?.usageMetadata?.promptTokensDetails;
  if (!Array.isArray(details)) return undefined;
  let tokens: number | undefined;
  for (const detail of details as { modality?: unknown; tokenCount?: unknown }[]) {
    if (
      (detail?.modality === "VIDEO" || detail?.modality === "AUDIO") &&
      typeof detail.tokenCount === "number"
    ) {
      tokens = (tokens ?? 0) + detail.tokenCount;
    }
  }
  // No entry for the video: unknown, not none (review).
  return tokens;
}

const VIDEO_CALL = { google: { mediaResolution: "MEDIA_RESOLUTION_LOW" } } as const;

// Speech from a transcript (the audio overview). Gemini's TTS takes its input as `turns`
// (text, speaker, style) in the provider's options, the top-level text then stays empty.
export type SpeechOptions = Signal & {
  text: string;
  // A prebuilt voice for one speaker; two speakers name theirs in the Google options.
  voice?: string;
  // A BCP 47 code ("de-DE"); the provider detects the language without one.
  language?: string;
  google?: GoogleSpeechModelOptions;
  // The SDK's retries of a failed call (rate limits, server errors); its default is 2.
  maxRetries?: number;
};

export type Speech = { audio: Uint8Array; mediaType: string };

// One image from a text prompt (the infographic). Gemini's image models take an aspect
// ratio, no size.
export type ImageOptions = Signal & {
  prompt: string;
  aspectRatio: `${number}:${number}`;
};

// Its bytes, with the type and size read from them (./image.ts), not the answer's claim.
export type GeneratedImage = ImageInfo & { data: Uint8Array };

// Each attempt is billed (IMAGE_PRICE_USD): one retry, for rate limits, server errors
// and an empty answer the provider didn't call final; the job's attempts come after.
const IMAGE_RETRIES = 1;

// Batches of the model's maximum (Google: 100 per call), a few at a time: an upload's
// hundreds of chunks shouldn't run into the per-minute quota at once.
const EMBED_PARALLEL_CALLS = 2;

// The column is vector(768): a model that answers with another size would only fail at
// the insert, far from the cause. And unit length: gemini-embedding-2 answers so at 768
// dimensions, gemini-embedding-001 (a setting away) with a norm of about 0.59 (both
// measured), and retrieval by inner product or L2 distance ranks by length then. A zero
// or non-finite vector has no direction (cosine distance NaN in pgvector): an error here.
function unitVector(embedding: number[]): number[] {
  if (embedding.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Embedding has ${embedding.length} dimensions, expected ${EMBEDDING_DIMENSIONS}`,
    );
  }
  const norm = Math.hypot(...embedding);
  if (!Number.isFinite(norm) || norm === 0) {
    throw new Error(`An embedding of norm ${norm} can't be normalized`);
  }
  return embedding.map((value) => value / norm);
}

export type AiOptions = {
  // Where reservations go: the database's budget by default; tests pass their own.
  meter?: Meter;
  // Traces of the calls (./telemetry.ts): on with a DSN, without prompts and outputs
  // unless AI_TRACE_CONTENT; tests pass their own.
  telemetry?: TelemetrySettings;
};

function telemetryFromEnv(): TelemetrySettings {
  const env = observabilityEnv();
  return { enabled: tracesModelCalls(env), content: env.AI_TRACE_CONTENT };
}

// Wraps every tool's execute so it runs in the scope the answer was asked in: a stream's
// tools are called from wherever the stream is read.
function scopedTools<TOOLS extends ToolSet>(tools: TOOLS): TOOLS {
  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => [
      name,
      tool.execute ? { ...tool, execute: bindScope(tool.execute) } : tool,
    ]),
  ) as TOOLS;
}

export function createAi(rawModels: Models, settings: AiOptions = {}) {
  const meter = settings.meter ?? dbMeter;
  // The models for one call of a helper below, metered for the scope (user, feature) the
  // helper was called in: a stream's later steps run where it's read, outside that scope.
  const metered = (): Models => meterModels(rawModels, meter, captureScope());
  const tracing = settings.telemetry ?? telemetryFromEnv();
  // A call's telemetry options, named for the scope the helper was called in (as
  // `metered`: a stream's later steps run outside it).
  const traced = () => callTelemetry(tracing, currentTrace());
  return {
    // Chunks for the index. RETRIEVAL_DOCUMENT and RETRIEVAL_QUERY embed into one space,
    // tuned for queries finding documents (gemini-embedding-001). gemini-embedding-2
    // ignores them: its vectors are the same with either task type or none, and
    // OpenRouter's (which has no field for one) are identical to Gemini's (measured
    // 2026-12-02, docs/reviews/2026-12-02-embeddings-openrouter.md).
    async embedDocuments(texts: string[], options: Signal = {}): Promise<number[][]> {
      if (texts.length === 0) return [];
      const { embeddings } = await embedMany({
        model: metered().embedding,
        values: texts,
        maxParallelCalls: EMBED_PARALLEL_CALLS,
        ...traced(),
        providerOptions: {
          google: {
            outputDimensionality: EMBEDDING_DIMENSIONS,
            taskType: "RETRIEVAL_DOCUMENT",
          },
        },
        abortSignal: options.abortSignal,
      });
      return embeddings.map(unitVector);
    },

    async embedQuery(text: string, options: Signal = {}): Promise<number[]> {
      const { embedding } = await embed({
        model: metered().embedding,
        value: text,
        ...traced(),
        providerOptions: {
          google: {
            outputDimensionality: EMBEDDING_DIMENSIONS,
            taskType: "RETRIEVAL_QUERY",
          },
        },
        abortSignal: options.abortSignal,
      });
      return unitVector(embedding);
    },

    async generateText(options: GenerateOptions): Promise<string> {
      const { model, ...rest } = options;
      const result = await sdkGenerateText({
        ...rest,
        model: metered().language[model],
        ...traced(),
      });
      return result.text;
    },

    // Output.object: the model answers in JSON for the schema, and the SDK validates it
    // (NoObjectGeneratedError when it doesn't fit). `name` names the output for providers
    // that use it as guidance (and for the mock, ./mock.ts).
    async generateObject<T>(options: GenerateObjectOptions<T>): Promise<T> {
      const { model, schema, name, ...rest } = options;
      const result = await sdkGenerateText({
        ...rest,
        model: metered().language[model],
        output: Output.object({ schema, name }),
        ...traced(),
      });
      // A refusal without text (Gemini's safety block: no parts): the SDK parses no output
      // and reading it would throw NoOutputGeneratedError, which doesn't carry the finish
      // reason. With it, callers tell a refusal of the input from a broken answer.
      if (result.finishReason === "content-filter" && result.text === "") {
        throw new NoObjectGeneratedError({
          message: "The provider's content filter refused the request",
          text: "",
          response: result.response,
          usage: result.usage,
          finishReason: result.finishReason,
        });
      }
      return result.output;
    },

    // A short answer about a YouTube video (whether it goes on past a moment).
    async readVideoText(options: VideoOptions): Promise<VideoAnswer<string>> {
      const result = await sdkGenerateText({
        model: metered().video,
        instructions: options.instructions,
        prompt: videoPrompt(options),
        maxOutputTokens: options.maxOutputTokens,
        temperature: options.temperature,
        abortSignal: options.abortSignal,
        providerOptions: VIDEO_CALL,
        ...traced(),
      });
      return { output: result.text, videoTokens: videoTokensOf(result.providerMetadata) };
    },

    // A YouTube video's content as JSON for the schema (its transcript).
    async readVideo<T>(options: VideoObjectOptions<T>): Promise<VideoAnswer<T>> {
      // The step's own finish reason: a filter's stop after part of an answer fails the
      // SDK's parse of it (NoObjectGeneratedError), which carries only the unified one
      // (review).
      let stop: { finishReason?: string; raw?: string } = {};
      let result;
      try {
        result = await sdkGenerateText({
          model: metered().video,
          instructions: options.instructions,
          prompt: videoPrompt(options),
          maxOutputTokens: options.maxOutputTokens,
          temperature: options.temperature,
          abortSignal: options.abortSignal,
          output: Output.object({ schema: options.schema, name: options.name }),
          providerOptions: VIDEO_CALL,
          onStepEnd: (step) => {
            stop = { finishReason: step.finishReason, raw: step.rawFinishReason };
          },
          ...traced(),
        });
      } catch (error) {
        if (
          stop.finishReason === "content-filter" ||
          (NoObjectGeneratedError.isInstance(error) &&
            error.finishReason === "content-filter")
        ) {
          throw new VideoRefusedError(stop.raw, { cause: error });
        }
        throw error;
      }
      // Stopped by Gemini's filter without an answer to parse: which filter.
      if (result.finishReason === "content-filter") {
        throw new VideoRefusedError(result.rawFinishReason);
      }
      return {
        output: result.output,
        videoTokens: videoTokensOf(result.providerMetadata),
      };
    },

    // Whether searchWeb can run: before a search is counted to the user's day.
    canSearchWeb(model: Role = "fast"): boolean {
      return searchesWeb(metered().language[model]);
    },

    // Throws WebSearchUnavailableError without OpenRouter (or the mock).
    async searchWeb<T>(options: WebSearchOptions<T>): Promise<WebSearchResult<T>> {
      const { model, schema, name, maxResults, ...rest } = options;
      // The metered wrapper keeps the provider's name.
      const searching = metered().language[model];
      if (!searchesWeb(searching)) throw new WebSearchUnavailableError();
      const result = await sdkGenerateText({
        ...rest,
        model: searching,
        output: Output.object({ schema, name }),
        // Passed into the request body by the provider (doGenerate's providerOptions).
        providerOptions: { openrouter: { plugins: [webSearchPlugin(maxResults)] } },
        ...traced(),
      });
      if (result.finishReason === "content-filter" && result.text === "") {
        throw new NoObjectGeneratedError({
          message: "The provider's content filter refused the request",
          text: "",
          response: result.response,
          usage: result.usage,
          finishReason: result.finishReason,
        });
      }
      const found = result.sources.flatMap((source) =>
        source.sourceType === "url"
          ? [{ url: source.url, title: source.title ?? "" }]
          : [],
      );
      return { output: result.output, found };
    },

    async generateSpeech(options: SpeechOptions): Promise<Speech> {
      const { google, ...rest } = options;
      const result = await sdkGenerateSpeech({
        ...rest,
        // No outputFormat: Gemini answers with WAV then (measured, task 4.2), and raw PCM
        // would get a WAV header from the provider. ffmpeg reads the rate from it.
        model: metered().speech,
        ...(google && { providerOptions: { google } }),
        telemetry: speechTelemetry(tracing, currentTrace()),
      });
      return { audio: result.audio.uint8Array, mediaType: result.audio.mediaType };
    },

    // Throws InvalidImageError (./image.ts) for an answer that isn't a sane PNG, JPEG or
    // WebP, NoImageGeneratedError for none (isImageRefusal tells a refusal apart).
    async generateImage(options: ImageOptions): Promise<GeneratedImage> {
      // An answer that isn't base64 (a data URL, text) throws where the SDK decodes it:
      // while it detects the media type, or on the first access (review 5.6 #4).
      let data: Uint8Array;
      try {
        const { image } = await sdkGenerateImage({
          ...options,
          model: metered().image,
          n: 1,
          maxRetries: IMAGE_RETRIES,
        });
        data = image.uint8Array;
      } catch (error) {
        if (error instanceof DOMException && error.name === "InvalidCharacterError") {
          throw new InvalidImageError("The image's data isn't base64");
        }
        throw error;
      }
      return { ...checkImage(data), data };
    },

    // The chat's answer, streamed, with its search steps. A pass-through: the route needs
    // the full result (its UI message stream, usage, steps).
    streamChat<TOOLS extends ToolSet>(options: StreamChatOptions<TOOLS>) {
      return sdkStreamText<TOOLS>({
        ...options,
        tools: scopedTools(options.tools),
        model: metered().language.chat,
        ...traced(),
      });
    },

    // Streamed text without tools (a studio report). A pass-through like streamChat: the
    // caller reads the result's stream.
    streamGenerate(options: StreamGenerateOptions) {
      const { model, ...rest } = options;
      return sdkStreamText({ ...rest, model: metered().language[model], ...traced() });
    },
  };
}

export type Ai = ReturnType<typeof createAi>;

// Built on first use from the environment, so importing this module needs no key.
let defaultAi: Ai | undefined;

function ai(): Ai {
  defaultAi ??= createAi(createModels(aiEnv()));
  return defaultAi;
}

export function embedDocuments(texts: string[], options?: Signal): Promise<number[][]> {
  return ai().embedDocuments(texts, options);
}

export function embedQuery(text: string, options?: Signal): Promise<number[]> {
  return ai().embedQuery(text, options);
}

export function generateText(options: GenerateOptions): Promise<string> {
  return ai().generateText(options);
}

export function generateObject<T>(options: GenerateObjectOptions<T>): Promise<T> {
  return ai().generateObject(options);
}

export function readVideoText(options: VideoOptions): Promise<VideoAnswer<string>> {
  return ai().readVideoText(options);
}

export function readVideo<T>(options: VideoObjectOptions<T>): Promise<VideoAnswer<T>> {
  return ai().readVideo(options);
}

export function canSearchWeb(model?: Role): boolean {
  return ai().canSearchWeb(model);
}

export function searchWeb<T>(options: WebSearchOptions<T>): Promise<WebSearchResult<T>> {
  return ai().searchWeb(options);
}

export function generateSpeech(options: SpeechOptions): Promise<Speech> {
  return ai().generateSpeech(options);
}

export function generateImage(options: ImageOptions): Promise<GeneratedImage> {
  return ai().generateImage(options);
}

export function streamChat<TOOLS extends ToolSet>(options: StreamChatOptions<TOOLS>) {
  return ai().streamChat(options);
}

export function streamGenerate(options: StreamGenerateOptions) {
  return ai().streamGenerate(options);
}
