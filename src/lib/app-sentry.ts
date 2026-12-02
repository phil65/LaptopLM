import "server-only";

import { observabilityEnv } from "./env";

// The app's calls into Sentry outside src/instrumentation.ts; as there: no DSN, no SDK
// loaded. Route handlers only: the worker has its own SDK (@sentry/bun).

/**
 * Errors a route catches (and so Next's onRequestError never sees) but someone has to
 * look at: a provider refusing our key.
 */
export function reportError(error: unknown): void {
  if (!observabilityEnv().SENTRY_DSN) return;
  void import("@sentry/nextjs").then((Sentry) => Sentry.captureException(error));
}

/**
 * The signed-in user of this request, by ID only, on its trace (Rustrak's agent runs
 * show whose they are) and its errors.
 */
export async function traceUser(userId: string): Promise<void> {
  if (!observabilityEnv().SENTRY_DSN) return;
  const Sentry = await import("@sentry/nextjs");
  Sentry.setUser({ id: userId });
}
