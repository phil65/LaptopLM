// What a model call costs, in US dollars (task 6.1). OpenRouter reports each call's cost
// in its usage metadata, and that is taken when it is there; the table prices everything
// else (Gemini directly: speech, and the language models and embeddings when their
// provider is google) and every call's estimate before it is made.
//
// Prices per million tokens, as published on 2026-12-02: OpenRouter's models API
// (https://openrouter.ai/api/v1/models) for the language models, Gemini's pricing page
// (https://ai.google.dev/gemini-api/docs/pricing, standard tier) for embeddings and
// speech. Where both sell a model, the higher price (OpenRouter's, Gemini's plus about
// 10 %): an estimate that's too low lets the budget overshoot, one too high only refuses a
// call a little early. Gemini doubles gemini-3.8-flash's and its TTS model's prices on
// 2027-01-01 (announced on the pricing page); those entries carry the date.

export type TokenPrice = {
  // USD per million input (prompt) tokens: text, images, tool results.
  input: number;
  // USD per million output tokens, reasoning included; for speech the audio tokens.
  output: number;
  // From this UTC date on (YYYY-MM-DD); without one, from the start.
  since?: string;
};

// By the model ID without its vendor (OpenRouter's `google/gemini-3.8-flash` is Gemini's
// `gemini-3.8-flash`).
export const TOKEN_PRICES: Record<string, TokenPrice[]> = {
  // Gemini: 0.75 / 3.75 through 2026, 1.50 / 7.50 from 2027. OpenRouter: 0.825 / 4.125.
  "gemini-3.8-flash": [
    { input: 0.825, output: 4.125 },
    { input: 1.65, output: 8.25, since: "2027-01-01" },
  ],
  "gemini-3.7-flash": [{ input: 0.75, output: 3.75 }],
  "gemini-3.5-flash": [{ input: 1.5, output: 9 }],
  // The same on both.
  "gemini-3.5-flash-lite": [{ input: 0.3, output: 2.5 }],
  "gemini-3.1-flash-lite": [{ input: 0.25, output: 1.5 }],
  // Embeddings: input only. gemini-embedding-2 costs the same on OpenRouter (its models
  // API, 2026-12-02).
  "gemini-embedding-2": [{ input: 0.2, output: 0 }],
  "gemini-embedding-001": [{ input: 0.15, output: 0 }],
  // Text in, audio out.
  "gemini-3.8-flash-tts": [
    { input: 0.5, output: 9 },
    { input: 1, output: 18, since: "2027-01-01" },
  ],
};

// A model the table doesn't know (a setting changed, a mock model) is priced like the
// most expensive one in it: never cheaper than it may be.
const UNKNOWN: TokenPrice = Object.values(TOKEN_PRICES)
  .flat()
  .reduce(
    (most, price) => ({
      input: Math.max(most.input, price.input),
      output: Math.max(most.output, price.output),
    }),
    { input: 0, output: 0 },
  );

// docler runs on our own server (docling's layout models on its CPU): no bill, but a
// page costs time, and a 500-page PDF shouldn't be free while the budget counts every
// model call. A conversion counts per page at this price.
export const PAGE_PRICE = 0.0005;

// Gemini's speech: 25 audio tokens per second of audio (its pricing page).
export const AUDIO_TOKENS_PER_SECOND = 25;

// Audio in a prompt (an upload's transcription, src/lib/ingest/extract/audio.ts): Gemini
// counts 32 tokens a second (its token docs). The audio sent is always ours, MP3 at
// 32 kbit/s, 4,000 bytes a second; the estimate counts its seconds from its bytes.
export const AUDIO_INPUT_TOKENS_PER_SECOND = 32;
export const AUDIO_INPUT_BYTES_PER_SECOND = 4000;

// A public YouTube video Gemini reads itself (src/lib/ingest/extract/youtube-gemini.ts),
// its audio only: Gemini's docs say 32 tokens a second of audio (the estimate takes
// those, AUDIO_INPUT_TOKENS_PER_SECOND); measured on 2026-12-02, it bills 25 a second of
// a YouTube video's audio, counted as VIDEO (3,001 tokens for two minutes, 26 for one
// second). The video's length is read back from what it billed, at that rate.
export const YOUTUBE_AUDIO_TOKENS_PER_SECOND = 25;
// A video with its frames (none is sent today): 258 tokens a frame at Gemini's default
// resolution, a frame a second, with its audio; the estimate errs high.
export const VIDEO_TOKENS_PER_SECOND = 300;

// The mock models (AI_MOCK: E2E runs, local work) cost what the models they stand in for
// would, so the budget behaves in an E2E run as it does on the server.
const MOCKS: Record<string, string> = {
  "mock-chat": "gemini-3.8-flash",
  "mock-generate": "gemini-3.8-flash",
  "mock-fast": "gemini-3.5-flash-lite",
  "mock-video": "gemini-3.5-flash-lite",
  "mock-embedding": "gemini-embedding-2",
  "mock-speech": "gemini-3.8-flash-tts",
};

export function baseModelId(modelId: string): string {
  const slash = modelId.lastIndexOf("/");
  const base = slash === -1 ? modelId : modelId.slice(slash + 1);
  return MOCKS[base] ?? base;
}

/** Whether the table has the model's price (unknown ones cost UNKNOWN's). */
export function isPriced(modelId: string): boolean {
  return baseModelId(modelId) in TOKEN_PRICES;
}

/** The model's price on `at`'s UTC day. */
export function tokenPrice(modelId: string, at: Date = new Date()): TokenPrice {
  const entries = TOKEN_PRICES[baseModelId(modelId)];
  if (!entries) return UNKNOWN;
  const day = at.toISOString().slice(0, 10);
  let current: TokenPrice | undefined;
  for (const entry of entries) {
    if (entry.since === undefined || entry.since <= day) current = entry;
  }
  return current ?? UNKNOWN;
}

export type TokenCounts = { inputTokens?: number; outputTokens?: number };

/** USD for the tokens at the model's price. */
export function tokenCost(
  modelId: string,
  { inputTokens = 0, outputTokens = 0 }: TokenCounts,
  at: Date = new Date(),
): number {
  const price = tokenPrice(modelId, at);
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}

/** USD for a conversion of `pages` pages. */
export function pagesCost(pages: number): number {
  return Math.max(0, pages) * PAGE_PRICE;
}
