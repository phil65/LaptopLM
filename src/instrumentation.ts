// Server-side errors and traces (src/lib/observability.ts): requests, and the model calls'
// spans in them (Sentry's Vercel AI integration on the AI SDK's telemetry channel, the
// options per call in src/lib/ai/telemetry.ts). Without SENTRY_DSN the SDK isn't even
// loaded: development, CI and the build report nothing.
import type { Instrumentation } from "next";

let enabled = false;

export async function register() {
  // Only the Node.js server (`next start` on Bun): no edge routes, and no browser SDK.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { observabilityEnv } = await import("@/lib/env");
  const { aiIntegrationOptions, sentryOptions } = await import("@/lib/observability");
  const env = observabilityEnv();
  const options = sentryOptions(env);
  if (!options) return;
  const Sentry = await import("@sentry/nextjs");
  Sentry.init({
    ...options,
    // A default with tracing on; here for its recording options, which outrank the
    // AI SDK's per call.
    integrations: [Sentry.vercelAIIntegration(aiIntegrationOptions(env))],
  });
  enabled = true;
}

export const onRequestError: Instrumentation.onRequestError = async (...args) => {
  if (!enabled) return;
  const Sentry = await import("@sentry/nextjs");
  return Sentry.captureRequestError(...args);
};
