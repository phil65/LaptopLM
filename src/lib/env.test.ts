import { describe, expect, test } from "bun:test";

import { parseEnv, schemas } from "./env";

const AUTH = {
  BETTER_AUTH_SECRET: "x".repeat(32),
  BETTER_AUTH_URL: "https://laptoplm.example",
  GITHUB_CLIENT_ID: "id",
  GITHUB_CLIENT_SECRET: "secret",
};

// Compose passes `X=${X:-}` and a `.env` may hold `X=`: both arrive as "".
describe("an empty variable counts as unset", () => {
  test("defaults apply", () => {
    expect(parseEnv("storage", schemas.storage, { STORAGE_DIR: "" })).toEqual({
      STORAGE_DIR: "./.data/files",
    });
    expect(
      parseEnv("auth", schemas.auth, { ...AUTH, GUEST_SIGNINS_PER_HOUR: "" })
        .GUEST_SIGNINS_PER_HOUR,
    ).toBe(5);
  });

  test("optional ones stay unset; tracing's defaults", () => {
    expect(
      parseEnv("observability", schemas.observability, {
        SENTRY_DSN: "",
        APP_COMMIT: "",
        NODE_ENV: "",
        AI_TRACE_CONTENT: "",
      }),
    ).toEqual({
      SENTRY_AI_TRACES_SAMPLE_RATE: 1,
      SENTRY_TRACES_SAMPLE_RATE: 0.1,
      AI_TRACE_CONTENT: false,
    });
  });

  test("tracing: content with `on`, rates between 0 and 1", () => {
    const env = parseEnv("observability", schemas.observability, {
      AI_TRACE_CONTENT: "on",
      SENTRY_TRACES_SAMPLE_RATE: "0",
    });
    expect(env.AI_TRACE_CONTENT).toBe(true);
    expect(env.SENTRY_TRACES_SAMPLE_RATE).toBe(0);
    expect(() =>
      parseEnv("observability", schemas.observability, {
        SENTRY_AI_TRACES_SAMPLE_RATE: "2",
      }),
    ).toThrow(/SENTRY_AI_TRACES_SAMPLE_RATE/);
  });

  test("required ones are missing", () => {
    expect(() => parseEnv("database", schemas.database, { DATABASE_URL: "" })).toThrow(
      /Invalid database environment/,
    );
    expect(() =>
      parseEnv("auth", schemas.auth, { ...AUTH, GITHUB_CLIENT_ID: "" }),
    ).toThrow(/GITHUB_CLIENT_ID/);
  });
});

test("set values are validated as before", () => {
  expect(
    parseEnv("auth", schemas.auth, { ...AUTH, GUEST_SIGNINS_PER_HOUR: "1000" })
      .GUEST_SIGNINS_PER_HOUR,
  ).toBe(1000);
  expect(() =>
    parseEnv("auth", schemas.auth, { ...AUTH, GUEST_SIGNINS_PER_HOUR: "0" }),
  ).toThrow(/Invalid auth environment/);
  expect(parseEnv("storage", schemas.storage, { STORAGE_DIR: "/data/files" })).toEqual({
    STORAGE_DIR: "/data/files",
  });
  expect(() =>
    parseEnv("observability", schemas.observability, { APP_COMMIT: "not-a-sha" }),
  ).toThrow(/APP_COMMIT/);
});

describe("ai", () => {
  test("defaults: the model IDs, no mock", () => {
    expect(parseEnv("ai", schemas.ai, { GEMINI_API_KEY: "key" })).toEqual({
      GEMINI_API_KEY: "key",
      LANGUAGE_PROVIDER: "google",
      MODEL_CHAT: "gemini-3.8-flash",
      MODEL_GENERATE: "gemini-3.8-flash",
      MODEL_FAST: "gemini-3.5-flash-lite",
      MODEL_VIDEO: "gemini-3.5-flash-lite",
      MODEL_EMBEDDING: "gemini-embedding-2",
      MODEL_SPEECH: "gemini-3.8-flash-tts",
      MODEL_IMAGE: "gemini-nano-banana-2.1",
      AI_MOCK: false,
    });
  });

  test("the key is required without AI_MOCK", () => {
    expect(() => parseEnv("ai", schemas.ai, {})).toThrow(/GEMINI_API_KEY/);
    expect(() =>
      parseEnv("ai", schemas.ai, { GEMINI_API_KEY: "", AI_MOCK: "0" }),
    ).toThrow(/GEMINI_API_KEY/);
    expect(parseEnv("ai", schemas.ai, { AI_MOCK: "1" }).AI_MOCK).toBe(true);
  });

  test("OpenRouter for the language models: its key, and still Gemini's", () => {
    const env = parseEnv("ai", schemas.ai, {
      LANGUAGE_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "or-key",
      GEMINI_API_KEY: "key",
    });
    expect(env).toMatchObject({
      LANGUAGE_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "or-key",
    });
    expect(() =>
      parseEnv("ai", schemas.ai, {
        LANGUAGE_PROVIDER: "openrouter",
        GEMINI_API_KEY: "key",
      }),
    ).toThrow(/OPENROUTER_API_KEY is required when LANGUAGE_PROVIDER=openrouter/);
    expect(() =>
      parseEnv("ai", schemas.ai, {
        LANGUAGE_PROVIDER: "openrouter",
        OPENROUTER_API_KEY: "",
        GEMINI_API_KEY: "key",
      }),
    ).toThrow(/OPENROUTER_API_KEY/);
    // Speech stays on Gemini: its key is required with OpenRouter too.
    expect(() =>
      parseEnv("ai", schemas.ai, {
        LANGUAGE_PROVIDER: "openrouter",
        OPENROUTER_API_KEY: "k",
      }),
    ).toThrow(/GEMINI_API_KEY/);
    expect(() => parseEnv("ai", schemas.ai, { LANGUAGE_PROVIDER: "openai" })).toThrow(
      /LANGUAGE_PROVIDER/,
    );
    // The mock models need neither key.
    expect(
      parseEnv("ai", schemas.ai, { LANGUAGE_PROVIDER: "openrouter", AI_MOCK: "1" })
        .AI_MOCK,
    ).toBe(true);
  });

  test("the image model: the language models' provider unless IMAGE_PROVIDER says", () => {
    expect(
      parseEnv("ai", schemas.ai, { GEMINI_API_KEY: "key", MODEL_IMAGE: "image-model" }),
    ).toMatchObject({ MODEL_IMAGE: "image-model" });
    // OpenRouter for images only (Gemini's free tier draws none): its key is needed.
    expect(() =>
      parseEnv("ai", schemas.ai, { GEMINI_API_KEY: "key", IMAGE_PROVIDER: "openrouter" }),
    ).toThrow(/OPENROUTER_API_KEY is required when IMAGE_PROVIDER=openrouter/);
    expect(
      parseEnv("ai", schemas.ai, {
        GEMINI_API_KEY: "key",
        IMAGE_PROVIDER: "openrouter",
        OPENROUTER_API_KEY: "or-key",
      }).IMAGE_PROVIDER,
    ).toBe("openrouter");
    expect(() =>
      parseEnv("ai", schemas.ai, { GEMINI_API_KEY: "key", IMAGE_PROVIDER: "openai" }),
    ).toThrow(/IMAGE_PROVIDER/);
  });

  test("the embeddings: the language models' provider unless EMBEDDING_PROVIDER says", () => {
    expect(
      parseEnv("ai", schemas.ai, { GEMINI_API_KEY: "key" }).EMBEDDING_PROVIDER,
    ).toBeUndefined();
    expect(() =>
      parseEnv("ai", schemas.ai, {
        GEMINI_API_KEY: "key",
        EMBEDDING_PROVIDER: "openrouter",
      }),
    ).toThrow(/OPENROUTER_API_KEY is required when EMBEDDING_PROVIDER=openrouter/);
    expect(
      parseEnv("ai", schemas.ai, {
        GEMINI_API_KEY: "key",
        EMBEDDING_PROVIDER: "openrouter",
        OPENROUTER_API_KEY: "or-key",
      }).EMBEDDING_PROVIDER,
    ).toBe("openrouter");
    expect(() =>
      parseEnv("ai", schemas.ai, { GEMINI_API_KEY: "key", EMBEDDING_PROVIDER: "openai" }),
    ).toThrow(/EMBEDDING_PROVIDER/);
  });

  test("AI_MOCK is refused on the server (APP_ENV=production), not by NODE_ENV", () => {
    expect(() =>
      parseEnv("ai", schemas.ai, {
        AI_MOCK: "1",
        APP_ENV: "production",
        GEMINI_API_KEY: "k",
      }),
    ).toThrow(/AI_MOCK is not allowed when APP_ENV=production/);
    expect(
      parseEnv("ai", schemas.ai, {
        AI_MOCK: "",
        APP_ENV: "production",
        GEMINI_API_KEY: "k",
      }).AI_MOCK,
    ).toBe(false);
    // `next start` in an E2E run: NODE_ENV is production, mocks stay allowed.
    expect(
      parseEnv("ai", schemas.ai, { AI_MOCK: "1", NODE_ENV: "production" }).AI_MOCK,
    ).toBe(true);
  });

  test("AI_MOCK takes booleans only", () => {
    expect(parseEnv("ai", schemas.ai, { AI_MOCK: "true" }).AI_MOCK).toBe(true);
    expect(() => parseEnv("ai", schemas.ai, { AI_MOCK: "maybe" })).toThrow(/AI_MOCK/);
  });
});

test("docler: a URL, the token optional", () => {
  expect(
    parseEnv("docler", schemas.docler, { DOCLER_URL: "http://docler:9090" }),
  ).toEqual({
    DOCLER_URL: "http://docler:9090",
    DOCLER_MAX_PAGES: 300,
  });
  expect(() => parseEnv("docler", schemas.docler, { DOCLER_URL: "" })).toThrow(
    /DOCLER_URL/,
  );
  expect(() => parseEnv("docler", schemas.docler, { DOCLER_URL: "file:///etc" })).toThrow(
    /DOCLER_URL/,
  );
});

test("limits: defaults, positive integers", () => {
  expect(parseEnv("limits", schemas.limits, {})).toEqual({
    MAX_UPLOAD_MB: 20,
    MAX_URLS_PER_ADD: 10,
    MAX_SOURCES_PER_NOTEBOOK: 50,
    MAX_ACTIVE_STUDIO_OUTPUTS: 20,
  });
  expect(parseEnv("limits", schemas.limits, { MAX_UPLOAD_MB: "5" }).MAX_UPLOAD_MB).toBe(
    5,
  );
  expect(() =>
    parseEnv("limits", schemas.limits, { MAX_SOURCES_PER_NOTEBOOK: "0" }),
  ).toThrow(/MAX_SOURCES_PER_NOTEBOOK/);
});

test("quotas: the spec's example values for guests, higher for signed-in users", () => {
  const quotas = parseEnv("quotas", schemas.quotas, {});
  expect(quotas).toMatchObject({
    DAILY_BUDGET_USD: 10,
    GUESTS_DAILY_BUDGET_USD: 4,
    GUEST_MAX_NOTEBOOKS: 3,
    GUEST_MAX_SOURCES_PER_NOTEBOOK: 10,
    GUEST_AUDIO_PER_DAY: 3,
  });
  // Guests upload up to MAX_UPLOAD_MB (20, limits).
  expect(quotas.USER_MAX_UPLOAD_MB).toBeGreaterThan(20);
  expect(quotas.USER_MAX_NOTEBOOKS).toBeGreaterThan(quotas.GUEST_MAX_NOTEBOOKS);
  expect(quotas.USER_AUDIO_PER_DAY).toBeGreaterThan(quotas.GUEST_AUDIO_PER_DAY);
  expect(quotas).toMatchObject({
    GUEST_VIDEO_PER_DAY: 2,
    USER_VIDEO_PER_DAY: 5,
    GUEST_INFOGRAPHIC_PER_DAY: 3,
    USER_INFOGRAPHIC_PER_DAY: 10,
  });
  expect(quotas.USER_DAILY_SPEND_USD).toBeGreaterThan(quotas.GUEST_DAILY_SPEND_USD);
  // Guests together leave more than half of the day's budget to signed-in users.
  expect(quotas.GUESTS_DAILY_BUDGET_USD).toBeLessThan(quotas.DAILY_BUDGET_USD / 2);
  expect(quotas.GUESTS_DAILY_BUDGET_USD).toBeGreaterThan(quotas.GUEST_DAILY_SPEND_USD);
  expect(quotas.USER_MAX_STORAGE_MB).toBeGreaterThan(quotas.GUEST_MAX_STORAGE_MB);
  expect(quotas.USER_COPIES_PER_DAY).toBeGreaterThan(quotas.GUEST_COPIES_PER_DAY);
  expect(quotas.USER_PRESENTATION_PER_DAY).toBeGreaterThan(
    quotas.GUEST_PRESENTATION_PER_DAY,
  );
  expect(quotas.GUEST_MAX_ACTIVE_STUDIO_OUTPUTS).toBe(3);
  expect(quotas).toMatchObject({ GUEST_DISCOVER_PER_DAY: 5, USER_DISCOVER_PER_DAY: 30 });
  expect(quotas.USER_REQUESTS_PER_MINUTE).toBeGreaterThan(
    quotas.GUEST_REQUESTS_PER_MINUTE,
  );
  expect(
    parseEnv("quotas", schemas.quotas, { DAILY_BUDGET_USD: "0.25" }).DAILY_BUDGET_USD,
  ).toBe(0.25);
  expect(() => parseEnv("quotas", schemas.quotas, { DAILY_BUDGET_USD: "-1" })).toThrow(
    /DAILY_BUDGET_USD/,
  );
});

describe("test site", () => {
  test("off by default, a port when set", () => {
    expect(parseEnv("test site", schemas.testSite, {}).E2E_SITE_PORT).toBeUndefined();
    expect(
      parseEnv("test site", schemas.testSite, { E2E_SITE_PORT: "4123" }).E2E_SITE_PORT,
    ).toBe(4123);
    expect(() =>
      parseEnv("test site", schemas.testSite, { E2E_SITE_PORT: "70000" }),
    ).toThrow(/E2E_SITE_PORT/);
  });

  test("refused on the server (APP_ENV=production): it opens a way past the address check", () => {
    expect(() =>
      parseEnv("test site", schemas.testSite, {
        E2E_SITE_PORT: "4123",
        APP_ENV: "production",
      }),
    ).toThrow(/E2E_SITE_PORT is not allowed when APP_ENV=production/);
    expect(
      parseEnv("test site", schemas.testSite, { APP_ENV: "production" }).E2E_SITE_PORT,
    ).toBeUndefined();
  });
});
