import "server-only";

import { APICallError, RetryError } from "ai";

import { JobError } from "@/lib/jobs/registry";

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

type Refusal = { status: number; text: string };

// The provider's status and words. OpenRouter also answers with an error in a 200 body
// (the provider throws it as an APICallError with status 200, the real code in `data`),
// and mid-stream with an error object `{ code, message }` instead of a thrown error.
function refusal(cause: unknown): Refusal | undefined {
  if (APICallError.isInstance(cause)) {
    if (cause.statusCode === undefined) return undefined;
    const text = `${cause.message} ${cause.responseBody ?? ""}`;
    const code = errorCode(cause.data);
    if (cause.statusCode < 300 && code !== undefined) return { status: code, text };
    return { status: cause.statusCode, text };
  }
  const code = errorCode(cause);
  if (code === undefined) return undefined;
  const message = (cause as { message?: unknown }).message;
  return { status: code, text: typeof message === "string" ? message : "" };
}

// An HTTP status in an error body's `code` (OpenRouter: a number; other codes are
// strings like "invalid_request" and say nothing here).
function errorCode(data: unknown): number | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const code = (data as { code?: unknown }).code;
  return typeof code === "number" && Number.isInteger(code) && code >= 400 && code < 600
    ? code
    : undefined;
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
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  console.warn(`A model call failed (${messages.busy})`, cause);
  const refused = refusal(cause);
  if (refused) {
    const { status, text } = refused;
    if (INPUT_REJECTED.has(status) && !CONFIG_PROBLEM.test(text)) {
      return new JobError(messages.rejected, { retryable: false, cause });
    }
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return new JobError(UNAVAILABLE, { retryable: true, report: true, cause });
    }
  }
  return new JobError(messages.busy, { retryable: true, cause });
}
