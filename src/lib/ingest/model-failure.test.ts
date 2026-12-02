import { describe, expect, test } from "bun:test";

import { APICallError, RetryError } from "ai";

import { JobError } from "@/lib/jobs/registry";

import { modelFailure, UNAVAILABLE } from "./model-failure";

const MESSAGES = { busy: "Busy.", rejected: "Rejected." };
const OPENROUTER = "https://openrouter.ai/api/v1/chat/completions";

function failure(error: unknown): JobError {
  const mapped = modelFailure(error, MESSAGES, new AbortController().signal);
  expect(mapped).toBeInstanceOf(JobError);
  return mapped as JobError;
}

// As @openrouter/ai-sdk-provider throws them: its error body, parsed into `data`.
function openRouterError(statusCode: number, code: number | string, message: string) {
  const body = { error: { code, message } };
  return new APICallError({
    message,
    url: OPENROUTER,
    requestBodyValues: {},
    statusCode,
    responseBody: JSON.stringify(body),
    data: statusCode === 200 ? body.error : body,
    isRetryable: statusCode === 429 || statusCode >= 500,
  });
}

describe("OpenRouter's refusals", () => {
  test("402, no credits: the service is unavailable, retried, reported", () => {
    const error = failure(
      openRouterError(
        402,
        402,
        "Insufficient credits. Add more using https://openrouter.ai/credits",
      ),
    );
    expect(error).toMatchObject({ message: UNAVAILABLE, retryable: true, report: true });
  });

  test("401 (a wrong key) and 404 (no endpoint for the model): unavailable, reported", () => {
    for (const status of [401, 403, 404]) {
      expect(
        failure(openRouterError(status, status, "No auth credentials found")),
      ).toMatchObject({
        message: UNAVAILABLE,
        report: true,
      });
    }
  });

  test("429 after the SDK's retries: busy, retried, not reported", () => {
    const limited = openRouterError(429, 429, "Rate limit exceeded: free-models-per-day");
    const error = failure(
      new RetryError({
        message: "Failed after 3 attempts",
        reason: "maxRetriesExceeded",
        errors: [limited],
      }),
    );
    expect(error).toMatchObject({ message: "Busy.", retryable: true, report: false });
  });

  test("502 and 503 (the upstream down): busy", () => {
    for (const status of [502, 503]) {
      expect(
        failure(openRouterError(status, status, "Provider returned error")),
      ).toMatchObject({
        message: "Busy.",
        report: false,
      });
    }
  });

  test("an error in a 200 body counts by its own code", () => {
    expect(failure(openRouterError(200, 402, "Insufficient credits"))).toMatchObject({
      message: UNAVAILABLE,
      report: true,
    });
    expect(failure(openRouterError(200, 502, "Upstream error"))).toMatchObject({
      message: "Busy.",
      report: false,
    });
    expect(failure(openRouterError(200, 400, "Invalid image"))).toMatchObject({
      message: "Rejected.",
      retryable: false,
    });
    // A code that is no status says nothing: busy.
    expect(failure(openRouterError(200, "server_error", "Oops"))).toMatchObject({
      message: "Busy.",
    });
  });

  test("a mid-stream error object counts by its code", () => {
    expect(failure({ code: 402, message: "Insufficient credits" })).toMatchObject({
      message: UNAVAILABLE,
      report: true,
    });
    expect(failure({ code: 502, message: "Upstream error" })).toMatchObject({
      message: "Busy.",
    });
  });

  test("400 for the input: rejected for good; for an unknown model ID: ours, reported", () => {
    expect(failure(openRouterError(400, 400, "Prompt is too long"))).toMatchObject({
      message: "Rejected.",
      retryable: false,
    });
    expect(
      failure(openRouterError(400, 400, "google/gemini-9-flash is not a valid model ID")),
    ).toMatchObject({ message: UNAVAILABLE, retryable: true, report: true });
  });
});

describe("OpenRouter's refusals (review)", () => {
  test("403 for flagged input: rejected for good; other 403s: ours", () => {
    expect(
      failure(
        openRouterError(
          403,
          403,
          "Your chosen model requires moderation and your input was flagged",
        ),
      ),
    ).toMatchObject({ message: "Rejected.", retryable: false });
    expect(failure(openRouterError(403, 403, "Key limit exceeded"))).toMatchObject({
      message: UNAVAILABLE,
      report: true,
    });
  });

  test("a mid-stream 400 whose upstream words name the key: ours, reported", () => {
    expect(
      failure({
        code: 400,
        message: "Provider returned error",
        metadata: { raw: "API key not valid", provider_name: "Google" },
      }),
    ).toMatchObject({ message: UNAVAILABLE, report: true });
  });

  test("the code in an `error` envelope, also without a status", () => {
    const enveloped = new APICallError({
      message: "Insufficient credits",
      url: OPENROUTER,
      requestBodyValues: {},
      statusCode: 200,
      data: { error: { code: 402, message: "Insufficient credits" } },
    });
    expect(failure(enveloped)).toMatchObject({ message: UNAVAILABLE, report: true });
    const statusless = new APICallError({
      message: "Insufficient credits",
      url: OPENROUTER,
      requestBodyValues: {},
      data: { code: 402 },
    });
    expect(failure(statusless)).toMatchObject({ message: UNAVAILABLE, report: true });
  });
});

describe("Gemini's refusals (unchanged)", () => {
  test("an invalid key is a 400 naming the key: unavailable, reported", () => {
    const error = new APICallError({
      message: "API key not valid. Please pass a valid API key.",
      url: "https://generativelanguage.googleapis.com",
      requestBodyValues: {},
      statusCode: 400,
    });
    expect(failure(error)).toMatchObject({ message: UNAVAILABLE, report: true });
  });

  test("an abort and a JobError go up as they are", () => {
    const controller = new AbortController();
    controller.abort();
    const abort = new Error("aborted");
    expect(modelFailure(abort, MESSAGES, controller.signal)).toBe(abort);
    const own = new JobError("Own.", { retryable: false });
    expect(modelFailure(own, MESSAGES, new AbortController().signal)).toBe(own);
  });
});
