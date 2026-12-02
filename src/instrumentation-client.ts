import * as Sentry from "@sentry/nextjs";
import { config } from "zod/v4/core";

import { browserSentryOptions } from "@/lib/browser-observability";

// Runs in the browser before the app's code (Next.js: instrumentation-client).
//
// Zod probes once whether it may compile its parsers with `new Function`, when the first
// object schema is created (for the AI SDK, which checks the chat's streamed chunks with
// Zod: when its modules load). The Content Security Policy has no 'unsafe-eval', and the
// browser reports the probe as a violation even though Zod catches it. Jitless, there is
// no probe and the parsers run interpreted. Here, so it's set before any module of any
// page creates a schema (review 2.5 #10); the config is Zod's global one. First: the
// modules imported above create no schema (Sentry doesn't load Zod).
config({ jitless: true });

// Browser errors, sessions and Web Vitals, through our own server to Rustrak
// (src/lib/browser-observability.ts). The DSN is inlined at build time (Dockerfile);
// without one, as in development and CI's build, the SDK stays off.
const options = browserSentryOptions({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  release: process.env.NEXT_PUBLIC_APP_COMMIT,
  tracesSampleRate: process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE,
  production: process.env.NODE_ENV === "production",
});
if (options) Sentry.init(options);

// Navigations as transactions (with their Web Vitals); a no-op without init.
// oxlint-disable-next-line import/namespace -- the browser build exports it; oxlint resolves the server entry
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
