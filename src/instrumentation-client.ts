import { config } from "zod/v4/core";

// Runs in the browser before the app's code (Next.js: instrumentation-client).
//
// Zod probes once whether it may compile its parsers with `new Function`, when the first
// object schema is created (for the AI SDK, which checks the chat's streamed chunks with
// Zod: when its modules load). The Content Security Policy has no 'unsafe-eval', and the
// browser reports the probe as a violation even though Zod catches it. Jitless, there is
// no probe and the parsers run interpreted. Here, so it's set before any module of any
// page creates a schema (review 2.5 #10); the config is Zod's global one.
config({ jitless: true });
