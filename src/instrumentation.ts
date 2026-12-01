// Server-side error reporting (src/lib/observability.ts). Without SENTRY_DSN the SDK isn't
// even loaded: development, CI and the build report nothing.
import type { Instrumentation } from "next";

let enabled = false;

export async function register() {
  // Only the Node.js server (`next start` on Bun): no edge routes, and no browser SDK.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { observabilityEnv } = await import("@/lib/env");
  const { sentryOptions } = await import("@/lib/observability");
  const options = sentryOptions(observabilityEnv());
  if (!options) return;
  const Sentry = await import("@sentry/nextjs");
  Sentry.init(options);
  enabled = true;
}

export const onRequestError: Instrumentation.onRequestError = async (...args) => {
  if (!enabled) return;
  const Sentry = await import("@sentry/nextjs");
  return Sentry.captureRequestError(...args);
};
