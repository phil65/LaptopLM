import { z } from "zod";

// Imported first by client code that brings Zod schemas into the browser (the AI SDK
// checks the chat's streamed chunks with them). Zod probes once whether it may compile its
// parsers with `new Function`, when the first object schema is created, which for the AI
// SDK is when its modules load: the Content Security Policy has no 'unsafe-eval', and the
// browser reports the probe as a violation even though Zod catches it. Jitless, there is
// no probe and the parsers run interpreted. Its own module, so that it runs before the
// modules that create schemas (imports run in order).
z.config({ jitless: true });
