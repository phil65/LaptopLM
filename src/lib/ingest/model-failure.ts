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
// Gemini answers an invalid API key with 400, not 401.
const KEY_PROBLEM = /api[ _-]?key/i;

// The provider's words stay in the log (they name models, quotas, request IDs). A request
// refused for its input (400, 413, 422) fails the same way again. The provider's other
// refusals (a key, billing, a model ID: 401, 402, 403, 404) are no fault of the input:
// retried, and reported, since someone has to fix them. Rate limits, server errors and
// invalid answers may pass on the next attempt. An abort is the job's own (shutdown,
// timeout, lost lease) and goes up as it is.
export function modelFailure(
  error: unknown,
  messages: ModelFailureMessages,
  signal: AbortSignal,
): unknown {
  if (signal.aborted || error instanceof JobError) return error;
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  console.warn(`A model call failed (${messages.busy})`, cause);
  if (APICallError.isInstance(cause) && cause.statusCode !== undefined) {
    const status = cause.statusCode;
    const aboutKey = KEY_PROBLEM.test(`${cause.message} ${cause.responseBody ?? ""}`);
    if (INPUT_REJECTED.has(status) && !aboutKey) {
      return new JobError(messages.rejected, { retryable: false, cause });
    }
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return new JobError(UNAVAILABLE, { retryable: true, report: true, cause });
    }
  }
  return new JobError(messages.busy, { retryable: true, cause });
}
