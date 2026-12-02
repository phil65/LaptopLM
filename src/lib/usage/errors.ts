// The refusals of the budget, the quotas and the rate limits (tasks 6.1 and 6.2): one
// error class, its message written for the user. Routes answer it with 429 and the
// message; jobs fail with it (not retried: the next attempt would be refused the same
// way); the UI shows it where it already shows a refusal.

export type LimitKind =
  // The demo's global daily budget.
  | "budget"
  // A user's share of it.
  | "spend"
  // A count: notebooks, sources, audio overviews a day.
  | "quota"
  // Requests per minute.
  | "rate";

export class LimitError extends Error {
  readonly kind: LimitKind;
  // For a 429's Retry-After, where it's known.
  readonly retryAfterSeconds: number | undefined;

  constructor(
    kind: LimitKind,
    message: string,
    options: { retryAfterSeconds?: number } = {},
  ) {
    super(message);
    this.name = "LimitError";
    this.kind = kind;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

const SIGN_IN = "Sign in with GitHub for more";

export const MESSAGES = {
  budget:
    "The demo's daily budget is used up. AI features are back tomorrow; everything you made can still be read.",
  guestSpend: `You've used your share of today's AI budget. ${SIGN_IN}, or try again tomorrow.`,
  guestsBudget: `Guests have used up today's AI budget for guests. ${SIGN_IN}, or try again tomorrow.`,
  userSpend: "You've used your share of today's AI budget. Try again tomorrow.",
  rate: "Too many requests at once. Wait a moment and try again.",
  gone: "The account this was for no longer exists.",
  signIn: SIGN_IN,
};

// The AI SDK wraps what a model call throws: RetryError (its `errors`, `lastError`),
// errors with a `cause`. A LimitError from the budget is found inside them, a few levels
// deep at most.
export function findLimitError(error: unknown, depth = 0): LimitError | undefined {
  if (error instanceof LimitError) return error;
  if (depth > 5 || typeof error !== "object" || error === null) return undefined;
  const { cause, lastError, errors } = error as {
    cause?: unknown;
    lastError?: unknown;
    errors?: unknown;
  };
  const nested = [cause, lastError, ...(Array.isArray(errors) ? errors : [])];
  for (const inner of nested) {
    const found = findLimitError(inner, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/** A 429 with the refusal's message, in the shape the routes answer errors with. */
export function limitResponse(error: LimitError): Response {
  const headers: Record<string, string> = {};
  if (error.retryAfterSeconds !== undefined) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil(error.retryAfterSeconds)));
  }
  return Response.json(
    { error: error.kind === "rate" ? "rate-limited" : "limit", message: error.message },
    { status: 429, headers },
  );
}
