import "server-only";

import { z } from "zod";

// Each area reads and validates its own variables on first use, never at import time:
// `next build` and unit tests then run without secrets, and a missing variable fails
// where it is needed, naming the area.
//
// An empty variable counts as unset, so defaults apply: compose passes
// `APP_COMMIT=${APP_COMMIT:-}`, and a `.env` may hold `STORAGE_DIR=`.
export const schemas = {
  database: z.object({
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  }),
  storage: z.object({
    // Relative to the working directory; the container sets /data/files (a volume).
    STORAGE_DIR: z.string().min(1).default("./.data/files"),
  }),
  auth: z.object({
    // Signs session cookies and the OAuth state: `openssl rand -hex 32`.
    BETTER_AUTH_SECRET: z.string().min(32),
    // The public origin (OAuth callbacks, trusted origins): https://laptoplm.phil65.cloud.
    BETTER_AUTH_URL: z.url({ protocol: /^https?$/ }),
    GITHUB_CLIENT_ID: z.string().min(1),
    GITHUB_CLIENT_SECRET: z.string().min(1),
    // New guests per client IP and hour: guests can't be minted to get around the
    // per-user quotas. E2E runs set a high value.
    GUEST_SIGNINS_PER_HOUR: z.coerce.number().int().positive().default(5),
  }),
  observability: z.object({
    // Rustrak (Sentry protocol): http://<key>@rustrak:8080/<project> in the containers.
    // Unset, nothing is reported (development, CI, tests). The browser gets the same DSN
    // at build time (NEXT_PUBLIC_SENTRY_DSN) and sends through the app's tunnel, which
    // forwards only envelopes for this one.
    SENTRY_DSN: z.url({ protocol: /^https?$/ }).optional(),
    // The deployed git commit (deploy.sh), the events' release.
    APP_COMMIT: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/)
      .optional(),
    NODE_ENV: z.string().optional(),
    // Traces (src/lib/observability.ts), with a DSN only: the share of the requests and
    // jobs with model calls (the chat, reports, every job) whose trace is sent, and of
    // the other requests (pages, uploads, the API). Health checks never.
    SENTRY_AI_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(1),
    SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0.1),
    // Prompts and model outputs in the traces (`on`): users' documents and chats, so off
    // by default; a trace then says which feature, model, tokens and time, not the text.
    AI_TRACE_CONTENT: z.stringbool().default(false),
  }),
  ai: z
    .object({
      // Required unless AI_MOCK is on, also with OpenRouter (speech stays on Gemini);
      // passed to the provider explicitly, never read from the SDK's own default variable.
      GEMINI_API_KEY: z.string().min(1).optional(),
      // Who serves the language models (chat, generate, fast): Gemini directly, or the
      // same Gemini models through OpenRouter (the free Gemini tier allows 20 requests a
      // day). The model IDs stay Gemini's either way (src/lib/ai/index.ts maps them).
      LANGUAGE_PROVIDER: z.enum(["google", "openrouter"]).default("google"),
      // Required when LANGUAGE_PROVIDER=openrouter (and AI_MOCK is off).
      OPENROUTER_API_KEY: z.string().min(1).optional(),
      MODEL_CHAT: z.string().min(1).default("gemini-3.8-flash"),
      MODEL_GENERATE: z.string().min(1).default("gemini-3.8-flash"),
      // Summaries, transcription: fast and cheap.
      MODEL_FAST: z.string().min(1).default("gemini-3.5-flash-lite"),
      // A YouTube video without readable captions, read by Gemini directly with either
      // provider (src/lib/ingest/extract/youtube-gemini.ts): Gemini fetches the video
      // itself, OpenRouter's chat API has no part for it. A Gemini model ID.
      MODEL_VIDEO: z.string().min(1).default("gemini-3.5-flash-lite"),
      MODEL_EMBEDDING: z.string().min(1).default("gemini-embedding-2"),
      // Who serves the embeddings: the language models' provider unless set.
      // gemini-embedding-2 answers with the same vectors from either (measured
      // 2026-12-02): the stored ones stay valid. Not so gemini-embedding-001, whose task
      // types OpenRouter can't pass (switching then means re-embedding, as a new model
      // does). Gemini's free tier allows 1,000 embedding requests a day, OpenRouter bills
      // per token.
      EMBEDDING_PROVIDER: z.enum(["google", "openrouter"]).optional(),
      // The audio overview's voices (two speakers, a style per line): Gemini directly.
      MODEL_SPEECH: z.string().min(1).default("gemini-3.8-flash-tts"),
      // The infographic's image model (Gemini's "Nano Banana"), and who serves it: the
      // language models' provider unless set. Gemini's free tier allows no image calls
      // (quota 0, measured 2026-12-02), OpenRouter does (src/lib/ai/image.ts: the price).
      MODEL_IMAGE: z.string().min(1).default("gemini-nano-banana-2.1"),
      IMAGE_PROVIDER: z.enum(["google", "openrouter"]).optional(),
      // Mock models with deterministic output (src/lib/ai/mock.ts): E2E runs and local
      // work without a key.
      AI_MOCK: z.stringbool().default(false),
      // `production` on the deployed server (compose.yml). Not NODE_ENV: `next start` sets
      // that to production everywhere, also in E2E runs, which need the mock models.
      APP_ENV: z.string().optional(),
    })
    .superRefine((env, ctx) => {
      // The server on mock models would answer every user with canned text.
      if (env.AI_MOCK && env.APP_ENV === "production") {
        ctx.addIssue({
          code: "custom",
          path: ["AI_MOCK"],
          message: "AI_MOCK is not allowed when APP_ENV=production",
        });
      }
      if (!env.AI_MOCK && !env.GEMINI_API_KEY) {
        ctx.addIssue({
          code: "custom",
          path: ["GEMINI_API_KEY"],
          message: "GEMINI_API_KEY is required (or AI_MOCK=1 outside production)",
        });
      }
      if (
        !env.AI_MOCK &&
        env.LANGUAGE_PROVIDER === "openrouter" &&
        !env.OPENROUTER_API_KEY
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["OPENROUTER_API_KEY"],
          message: "OPENROUTER_API_KEY is required when LANGUAGE_PROVIDER=openrouter",
        });
      }
      for (const setting of ["IMAGE_PROVIDER", "EMBEDDING_PROVIDER"] as const) {
        if (
          !env.AI_MOCK &&
          env[setting] === "openrouter" &&
          env.LANGUAGE_PROVIDER !== "openrouter" &&
          !env.OPENROUTER_API_KEY
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["OPENROUTER_API_KEY"],
            message: `OPENROUTER_API_KEY is required when ${setting}=openrouter`,
          });
        }
      }
    }),
  docler: z.object({
    // The document converter: http://docler:9090 in the containers (docler_default).
    DOCLER_URL: z.url({ protocol: /^https?$/ }),
    // Its bearer token; a local docler may run without one.
    DOCLER_API_TOKEN: z.string().min(1).optional(),
    // A PDF's pages docling reads at most (the first ones): OCR takes seconds a page on
    // the CPU, and docler can't stop a conversion once it runs, also after our timeout.
    DOCLER_MAX_PAGES: z.coerce.number().int().positive().default(300),
  }),
  browser: z.object({
    // Chromium for the slides (marp-cli, src/lib/presentation/render.ts); without it the
    // usual paths are tried (Debian's chromium-headless-shell and chromium first).
    CHROME_PATH: z.string().min(1).optional(),
    // Chromium's sandbox needs user namespaces, which Docker's default seccomp profile
    // denies: the image sets it (marp-cli turns the sandbox off with it).
    CHROME_NO_SANDBOX: z.stringbool().optional(),
  }),
  limits: z.object({
    // A file's cap: guests' uploads and every file behind a URL (signed-in users upload
    // up to USER_MAX_UPLOAD_MB, quotas below).
    MAX_UPLOAD_MB: z.coerce.number().int().positive().default(20),
    MAX_URLS_PER_ADD: z.coerce.number().int().positive().default(10),
    // Signed-in users; guests have their own (quotas below).
    MAX_SOURCES_PER_NOTEBOOK: z.coerce.number().int().positive().default(50),
    // Studio outputs queued or running at once, per signed-in user (src/lib/studio-outputs);
    // guests: GUEST_MAX_ACTIVE_STUDIO_OUTPUTS (quotas).
    MAX_ACTIVE_STUDIO_OUTPUTS: z.coerce.number().int().positive().default(20),
  }),
  // The demo's model bill (src/lib/usage): the global daily budget, each user's share of
  // it, and the quotas per user, guests' and signed-in users' (the spec's Auth and
  // limits). A day is a UTC calendar day for the budget, the last 24 hours for quotas.
  quotas: z.object({
    // In US dollars, for everyone together; 0 turns the AI features off.
    DAILY_BUDGET_USD: z.coerce.number().nonnegative().default(10),
    // What all guests together may spend of it a day: a guest costs a click to make (five
    // per IP and hour, more over IPv6), so guests mustn't reach the part kept for
    // signed-in users (security review LIMITS-2).
    GUESTS_DAILY_BUDGET_USD: z.coerce.number().nonnegative().default(4),
    // What one user may spend of it a day: one guest can't use up the demo for everyone.
    // A guest's covers their three audio overviews a day (about $0.15 each with the
    // 2027 speech prices) with room for the rest.
    GUEST_DAILY_SPEND_USD: z.coerce.number().nonnegative().default(1),
    USER_DAILY_SPEND_USD: z.coerce.number().nonnegative().default(3),
    GUEST_MAX_NOTEBOOKS: z.coerce.number().int().positive().default(3),
    USER_MAX_NOTEBOOKS: z.coerce.number().int().positive().default(50),
    // Signed-in users: MAX_SOURCES_PER_NOTEBOOK (limits).
    GUEST_MAX_SOURCES_PER_NOTEBOOK: z.coerce.number().int().positive().default(10),
    // Guests: MAX_UPLOAD_MB (limits).
    USER_MAX_UPLOAD_MB: z.coerce.number().int().positive().default(50),
    // The uploaded files a user may keep in all, failed ones included (the disk is
    // shared with the server's other services).
    GUEST_MAX_STORAGE_MB: z.coerce.number().int().positive().default(100),
    USER_MAX_STORAGE_MB: z.coerce.number().int().positive().default(1000),
    // Studio outputs queued or running at once: the worker does one job at a time.
    // Signed-in users: MAX_ACTIVE_STUDIO_OUTPUTS (limits).
    GUEST_MAX_ACTIVE_STUDIO_OUTPUTS: z.coerce.number().int().positive().default(3),
    // Copies of a notebook a day ("Make a copy"): no model calls, but every chunk with its
    // embedding written again.
    GUEST_COPIES_PER_DAY: z.coerce.number().int().nonnegative().default(5),
    USER_COPIES_PER_DAY: z.coerce.number().int().nonnegative().default(20),
    // Studio outputs a day that cost the most: audio overviews (TTS), video overviews
    // (two model calls and TTS per slide), infographics (an image each), presentations
    // (their files).
    GUEST_AUDIO_PER_DAY: z.coerce.number().int().nonnegative().default(3),
    USER_AUDIO_PER_DAY: z.coerce.number().int().nonnegative().default(10),
    GUEST_VIDEO_PER_DAY: z.coerce.number().int().nonnegative().default(2),
    USER_VIDEO_PER_DAY: z.coerce.number().int().nonnegative().default(5),
    GUEST_INFOGRAPHIC_PER_DAY: z.coerce.number().int().nonnegative().default(3),
    USER_INFOGRAPHIC_PER_DAY: z.coerce.number().int().nonnegative().default(10),
    // Presentations cost little in model calls but store their slides (images, a PDF
    // and a PPTX: megabytes each).
    GUEST_PRESENTATION_PER_DAY: z.coerce.number().int().nonnegative().default(5),
    USER_PRESENTATION_PER_DAY: z.coerce.number().int().nonnegative().default(20),
    // Web searches for new sources a day ("Discover sources"): each is a search (about
    // $0.001) and a model call over its results (about $0.003; measured 2026-12-02).
    GUEST_DISCOVER_PER_DAY: z.coerce.number().int().nonnegative().default(5),
    USER_DISCOVER_PER_DAY: z.coerce.number().int().nonnegative().default(30),
    // Minutes of audio transcribed a day (uploads and audio behind URLs, task 8.3): a
    // minute costs about $0.0015 with the fast model, and holds the worker for seconds.
    GUEST_AUDIO_MINUTES_PER_DAY: z.coerce.number().int().nonnegative().default(30),
    USER_AUDIO_MINUTES_PER_DAY: z.coerce.number().int().nonnegative().default(180),
    // Requests to each AI route (chat, studio, adding sources, new notes, web searches)
    // per minute.
    GUEST_REQUESTS_PER_MINUTE: z.coerce.number().int().positive().default(10),
    USER_REQUESTS_PER_MINUTE: z.coerce.number().int().positive().default(30),
  }),
  // The E2E run's local web site (scripts/e2e.ts): the guarded fetch connects the one
  // host E2E_SITE_HOST (src/lib/fetch/guarded.ts) to 127.0.0.1 at this port, so a URL
  // source ingests without the internet; the mock search proposes its pages. A way past
  // the address check, so refused on the server like AI_MOCK.
  testSite: z
    .object({
      E2E_SITE_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
      APP_ENV: z.string().optional(),
    })
    .superRefine((env, ctx) => {
      if (env.E2E_SITE_PORT !== undefined && env.APP_ENV === "production") {
        ctx.addIssue({
          code: "custom",
          path: ["E2E_SITE_PORT"],
          message: "E2E_SITE_PORT is not allowed when APP_ENV=production",
        });
      }
    }),
};

export function parseEnv<T extends z.ZodType>(
  area: string,
  schema: T,
  env: Record<string, string | undefined>,
): z.output<T> {
  const set = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
  const result = schema.safeParse(set);
  if (!result.success) {
    throw new Error(`Invalid ${area} environment: ${z.prettifyError(result.error)}`);
  }
  return result.data;
}

function lazyEnv<T extends z.ZodType>(area: string, schema: T): () => z.output<T> {
  let cached: z.output<T> | undefined;
  return () => {
    cached ??= parseEnv(area, schema, process.env);
    return cached;
  };
}

export const dbEnv = lazyEnv("database", schemas.database);
export const storageEnv = lazyEnv("storage", schemas.storage);
export const authEnv = lazyEnv("auth", schemas.auth);
export const observabilityEnv = lazyEnv("observability", schemas.observability);
export const aiEnv = lazyEnv("ai", schemas.ai);
export const doclerEnv = lazyEnv("docler", schemas.docler);
export const limitsEnv = lazyEnv("limits", schemas.limits);
export const browserEnv = lazyEnv("browser", schemas.browser);
export const quotasEnv = lazyEnv("quotas", schemas.quotas);
export const testSiteEnv = lazyEnv("test site", schemas.testSite);

export type AuthEnv = ReturnType<typeof authEnv>;
export type AiEnv = ReturnType<typeof aiEnv>;
export type QuotasEnv = ReturnType<typeof quotasEnv>;
