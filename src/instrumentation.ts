// Server-side errors and traces (src/lib/observability.ts): requests, and the model calls'
// spans in them (Sentry's Vercel AI integration on the AI SDK's telemetry channel, the
// options per call in src/lib/ai/telemetry.ts). And the browser's events, which come
// through this server (the tunnel below). Without SENTRY_DSN the SDK isn't even loaded:
// development, CI and the build report nothing.
import type { Instrumentation } from "next";

let enabled = false;

export async function register() {
  // Only the Node.js server (`next start` on Bun): no edge routes. The browser's SDK is
  // src/instrumentation-client.ts.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { observabilityEnv } = await import("@/lib/env");
  const { aiIntegrationOptions, sentryOptions } = await import("@/lib/observability");
  const { TUNNEL_PATH } = await import("@/lib/browser-observability");
  const env = observabilityEnv();
  const options = sentryOptions(env);
  if (!options) return;
  const Sentry = await import("@sentry/nextjs");
  Sentry.init({
    ...options,
    // A default with tracing on; here for its recording options, which outrank the
    // AI SDK's per call.
    integrations: [
      Sentry.vercelAIIntegration(aiIntegrationOptions(env)),
      // The browser's envelopes (src/instrumentation-client.ts) come to TUNNEL_PATH, which
      // our own route serves (src/app/api/e/route.ts: a body cap and no client IP, which
      // Sentry's own handler would forward). Known here, so these requests get no span or
      // session: on Bun, @sentry/bun's HTTP server integration (which the Bun build of
      // @sentry/nextjs adds) wraps `next start`'s server and recognises them.
      Sentry.serveTunnelIntegration({ path: TUNNEL_PATH, intercept: false }),
    ],
  });
  enabled = true;
}

export const onRequestError: Instrumentation.onRequestError = async (...args) => {
  if (!enabled) return;
  const Sentry = await import("@sentry/nextjs");
  return Sentry.captureRequestError(...args);
};
