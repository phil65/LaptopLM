import "server-only";

import { APICallError, RetryError } from "ai";

import { JobError } from "@/lib/jobs/registry";
import { findLimitError } from "@/lib/usage/errors";

// How a failed model call fails a job, for every job that calls a model on untrusted
// input (a source's ingestion, the notebook summary).

export const UNAVAILABLE = "The AI service is unavailable right now, try again later.";

export type ModelFailureMessages = {
  // A transient failure: rate limits, server errors, an invalid answer.
  busy: string;
  // The request refused for its input: it fails the same way again.
  rejected: string;
};

// Rejections of the request itself, the input's fault: the same input fails again.
const INPUT_REJECTED = new Set([400, 413, 422]);
// 400s that are ours, not the input's: Gemini answers an invalid API key with 400 (not
// 401), OpenRouter an unknown model ID ("… is not a valid model ID").
const CONFIG_PROBLEM = /api[ _-]?key|not a valid model/i;
// OpenRouter's 403 for input its moderation flagged (for models that require it): the
// same input is flagged again. Its other 403s (a key's limits) stay ours.
const MODERATION = /flagged|moderation/i;

type Refusal = { status: number; text: string };

// The provider's status and words. OpenRouter also answers with an error in a 200 body
// (the provider throws it as an APICallError with status 200, the real code in `data`),
// and mid-stream with an error object `{ code, message }` instead of a thrown error.
function refusal(cause: unknown): Refusal | undefined {
  if (APICallError.isInstance(cause)) {
    const text = `${cause.message} ${cause.responseBody ?? ""}`;
    const code = errorCode(cause.data);
    if (cause.statusCode === undefined || cause.statusCode < 300) {
      return code === undefined ? undefined : { status: code, text };
    }
    return { status: cause.statusCode, text };
  }
  const code = errorCode(cause);
  if (code === undefined) return undefined;
  // The upstream's own words are in `metadata` (`raw`: an invalid key, say).
  const { message, metadata } = cause as { message?: unknown; metadata?: unknown };
  const text = [message, metadata === undefined ? "" : JSON.stringify(metadata)]
    .filter((part) => typeof part === "string")
    .join(" ");
  return { status: code, text };
}

// An HTTP status in an error body's `code`, at its top or in its `error` envelope
// (OpenRouter: a number; other codes are strings like "invalid_request" and say nothing
// here).
function errorCode(data: unknown): number | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { code, error } = data as { code?: unknown; error?: unknown };
  if (typeof code === "number" && Number.isInteger(code) && code >= 400 && code < 600) {
    return code;
  }
  return code === undefined ? errorCode(error) : undefined;
}

// The provider's words stay in the log (they name models, quotas, request IDs). A request
// refused for its input (400, 413, 422) fails the same way again. The provider's other
// refusals (a key, billing or no credits, a model ID: 401, 402, 403, 404) are no fault of
// the input: retried, and reported, since someone has to fix them. Rate limits, server
// errors (OpenRouter's 502 and 503: the upstream down) and invalid answers may pass on
// the next attempt. An abort is the job's own (shutdown, timeout, lost lease) and goes
// up as it is.
export function modelFailure(
  error: unknown,
  messages: ModelFailureMessages,
  signal: AbortSignal,
): unknown {
  if (signal.aborted || error instanceof JobError) return error;
  // The daily budget (or the user's share) refused the call before it went out: the user
  // reads why; retrying today is refused the same way.
  const limit = findLimitError(error);
  if (limit) return new JobError(limit.message, { retryable: false, cause: error });
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  console.warn(`A model call failed (${messages.busy})`, cause);
  const refused = refusal(cause);
  if (refused) {
    const { status, text } = refused;
    const forInput =
      (INPUT_REJECTED.has(status) && !CONFIG_PROBLEM.test(text)) ||
      (status === 403 && MODERATION.test(text));
    if (forInput) {
      return new JobError(messages.rejected, { retryable: false, cause });
    }
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return new JobError(UNAVAILABLE, { retryable: true, report: true, cause });
    }
  }
  return new JobError(messages.busy, { retryable: true, cause });
}
