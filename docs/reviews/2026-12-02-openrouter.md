# Review: the language models switchable to OpenRouter (2026-12-02)

- What: commit `2175f54` (`LANGUAGE_PROVIDER` / `OPENROUTER_API_KEY` in `src/lib/env.ts`,
  `src/lib/ai/openrouter.ts`, `createModels`, the chat's browser allowlist in
  `src/lib/chat/answer.ts`, OpenRouter's errors in `src/lib/ingest/model-failure.ts`),
  fixes in `6b0fe55`.
- Reviewer: Gemini 4 Neon (high), diff only, tests excluded; focus on metadata leaks,
  error mapping, key handling, the JSON tool-result middleware, reasoning vs
  `maxOutputTokens`, the worker under plain Bun.
- Triage: Claude (Opus 5.5), the implementer.

## Measured through OpenRouter (before the review)

Real calls with the owner's key, `google/*` models, provider "Google" (Vertex).

| Check | Result |
| --- | --- |
| Tool results as text | Any JSON object in a text tool result (our `{"passages":[1,2]}` head, or `{"a": 1}` inside a passage) makes OpenRouter pass only that object to Gemini: step 2's prompt grew by ~23 tokens instead of the passages', the answer was made up ("rose by 32 %", Web Summit). A result that is JSON as a whole arrives whole. Fixed before the commit: `jsonToolResults` sends text results as `{ "result": text }` (OpenRouter only) |
| Reasoning vs `max_tokens` | Counts against it: effort `high`, `max_tokens` 300: 285 reasoning + 11 text tokens, finish `length`; effort `low`: 0 reasoning, 246 text, `stop`. Hence `effort: "low"` for Gemini |
| (a) Source summary, `gemini-3.5-flash-lite`, `Output.object` | 2.8 s; valid summary, 5 topics, 3 questions; 654 in / 168 out, 0 reasoning |
| (b) Chat, `gemini-3.8-flash`, `search_sources` through `chatResponse` (stubbed search, two passages) | 3.0 s; one search ("Lisbon revenue rise"); "Revenue in the Lisbon office rose by 12 percent (reaching 4.7 million euros in 2026), primarily due to the new consulting line [1]."; citations [1]; steps 351/19 and 526/36 tokens, 0 reasoning; the browser's events only start, start-step, tool-input-*, tool-output-available, finish-step, text-*, data-citations, finish, none with provider metadata |
| (c) Audio script, short Deep Dive, `gemini-3.8-flash` | 6.4 s; 14 lines, host/guest with styles; 839 in / 644 out, 0 reasoning |
| Report-like stream (study guide, `generate`, `maxOutputTokens` 4,096; after the rebase) | First text after 6.3 s, done in 10.2 s, finish `stop`; 160 in / 1,136 out, of which 663 reasoning even at `low`. No timeout (the free tier's 120 s timeout didn't recur) |

## How the findings were handled

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | `import "server-only"` in `openrouter.ts` crashes the plain-Bun worker | Rejected: every module of `src/lib/ai` (and `env.ts`, `db`) starts with it by rule (AGENTS.md); the worker, `bun test` and the scripts preload `src/bun-preload.ts`, which makes it empty. Checked: `bun --preload ./src/bun-preload.ts` loads `createModels` with `LANGUAGE_PROVIDER=openrouter` |
| 2 | `reasoning: { effort: "low" }` on every model: small `maxOutputTokens` starved; for an `anthropic/…` ID, `low` is a 1,024-token budget the call's `max_tokens` may not hold (a 400 counted as the input's) | Partly fixed: `low` only for `google/*` models, other vendors keep their default; test. For Gemini kept: measured 0 reasoning tokens at `low` for the short calls (a report used 663 of 4,096). No language call passes `providerOptions.google` (only the embeddings do, which stay on Gemini) |
| 3 | OpenRouter's 403 for moderation-flagged input counted as ours (retried, reported) | Fixed: a 403 naming moderation or flagged input is rejected for good; other 403s stay ours; tests |
| 4 | Mid-stream errors: the upstream's words in `metadata.raw` not checked (a key problem as a 400 counted as the input's); a code nested in `data.error` or an `APICallError` without a status ignored | Fixed: the metadata counts for the key check; the code is read from the `error` envelope too, and without a status; tests. (The installed provider puts the inner error into `data` for 200-body errors, so that case already worked) |
| 5 | `answer.add(value)` gets the chunks before `forBrowser` filters them: reasoning or metadata stored and shown after a reload | Rejected: `AnswerParts.add` keeps only text deltas and, for `search_sources`, the normalized query and the passage count (`{ type: "search", query, count }`); everything else is ignored, nothing provider-specific is stored |
| 6 | Transcription on `MODEL_FAST` moves to OpenRouter, which takes fewer audio types | Rejected: there is no audio transcription; `fast` transcribes images (`ingest/extract/image.ts`, bytes as a `file` part), which the provider sends as a base64 data URL OpenRouter accepts; PDFs are converted by docler, not sent to a model |
| 7 | `asJsonOutput` leaves mixed text-and-file `content` results as they are; JSON-wrapping changes what non-Gemini models see | Rejected: the one tool (`search_sources`) returns text; no tool returns files, so the mixed case can't occur (a file can't go inside JSON anyway). The wrapper is OpenRouter's own (`{ "result": … }` as Gemini's provider writes it too); other vendors read JSON tool results fine |

## Gemini's report

### 1. `src/lib/ai/openrouter.ts:1` (imported at `src/lib/ai/index.ts:22`) — `import "server-only"` crashes the plain-Bun worker at startup
- **What is wrong:** `openrouter.ts` executes a top-level `import "server-only"`, and `src/lib/ai/index.ts` statically imports `openRouterModels` from `./openrouter`. The `server-only` package only resolves to its no-op `./empty.js` under the `react-server` export condition (set by Next.js); under plain Bun, its `default` export throws immediately (`This module cannot be imported from a Client Component module...`).
- **Concrete scenario:** The background worker starts under plain Bun and imports `src/lib/ai/index.ts` (for embeddings or any language call) -> even when `LANGUAGE_PROVIDER=google` or `AI_MOCK=1`, module evaluation hits `src/lib/ai/openrouter.ts:1` -> throws synchronously and crashes the worker before any job runs.
- **What to check:** Verify whether the worker's Bun command or `bunfig.toml` sets `--conditions=react-server` or preloads a `server-only` shim, and check whether `src/lib/ai/index.ts` intentionally omits `import "server-only"` for the worker.
- **Confidence:** High

---

### 2. `src/lib/ai/openrouter.ts:90-98` — Hardcoded `reasoning: { effort: "low" }` on all roles can starve small `maxOutputTokens` budgets and break non-Gemini / non-reasoning models
- **What is wrong:** `{ reasoning: { effort: "low" } }` is baked into `chat`, `generate`, and `fast` unconditionally, even though reasoning tokens count against `max_tokens`, only multi-step tool calls need thought signatures, and `openRouterModelId` explicitly allows non-Gemini models (`anthropic/…`). Additionally, any caller passing `providerOptions: { google: { thinkingConfig: ... } }` (e.g., to disable thinking on `fast` or structured outputs) will have that override silently ignored by OpenRouter.
- **Concrete scenario:**
  1. A `fast` call (e.g., title/summary) or structured-output `generate` call sets a small `maxOutputTokens` (e.g., `256`–`1024`) -> reasoning tokens consume most or all of `max_tokens` -> response truncates mid-JSON or returns empty text (`finishReason: "length"`); in chat, because `forBrowser` drops `reasoning-*` chunks, the browser receives no visible text.
  2. `MODEL_CHAT` or `MODEL_FAST` is set to an Anthropic model (`anthropic/...`, per the comment at line 18) with `maxOutputTokens <= 1024` -> OpenRouter's `effort: "low"` maps to Anthropic's 1,024-token minimum thinking budget -> provider rejects with HTTP 400 (`max_tokens` must exceed `budget_tokens`), which `modelFailure` then misclassifies as non-retryable `INPUT_REJECTED` (blaming user input and never reporting the config failure). The same unreported 400 happens for any non-reasoning model that rejects `reasoning`.
- **What to check:** Check `maxOutputTokens` across all `fast`/`generate`/`chat` callers and check whether any caller passes `providerOptions.google` (such as `thinkingConfig` or `safetySettings`).
- **Confidence:** High

---

### 3. `src/lib/ingest/model-failure.ts:20, 72-76` — OpenRouter `403` moderation rejections are misclassified as retryable operator/config errors
- **What is wrong:** `INPUT_REJECTED` only contains `400`, `413`, and `422`, so all `403` responses enter the `400..499` config/billing branch (retried and reported). On OpenRouter, HTTP `403` is the documented status code for moderation-flagged user input (`"Your chosen model requires moderation and your input was flagged"`), not only key/permission failures.
- **Concrete scenario:** A user submits content flagged by OpenRouter's moderation -> OpenRouter returns `403` (HTTP, 200-body, or mid-stream `code: 403`) -> `modelFailure` treats it as an operator/config failure, retries the same flagged input repeatedly until attempts are exhausted, and alerts operators instead of failing fast with `JobError(messages.rejected, { retryable: false })`.
- **Confidence:** High

---

### 4. `src/lib/ingest/model-failure.ts:30-52` — `refusal()` drops `metadata` on mid-stream errors and misses nested `error.code` / missing `statusCode`
- **What is wrong:**
  1. In the mid-stream branch (`lines 38-41`), `refusal()` only reads `cause.message` into `text` and ignores `cause.metadata` (where OpenRouter places upstream details such as `metadata.raw`). When OpenRouter emits a mid-stream `{ code: 400, message: "Provider returned error", metadata: { raw: "..." } }`, `CONFIG_PROBLEM` only tests `"Provider returned error"`.
  2. In `errorCode()` (`lines 46-52`), only a top-level integer `data.code` is accepted—not a nested `data.error.code` (OpenRouter's raw error envelope) or numeric string code—and `line 32` bails out if `APICallError.statusCode === undefined` before checking `errorCode(cause.data)`.
- **Concrete scenario:**
  1. Mid-stream OpenRouter error `{ code: 400, message: "Provider returned error", metadata: { raw: "...API key not valid..." } }` -> `text` is `"Provider returned error"` -> `CONFIG_PROBLEM.test(text)` is `false` -> misclassified as non-retryable `INPUT_REJECTED` (blames user input, never reported).
  2. An `APICallError` from a 200-body error arrives with `data: { error: { code: 402, message: "Insufficient credits" } }` (or `statusCode === undefined`) -> `errorCode(cause.data)` returns `undefined` -> `refusal()` returns `{ status: 200, text }` (or `undefined`) -> a 402 no-credits or 401 auth failure silently falls through to an unreported transient retry.
- **What to check:** Verify the exact `APICallError.data` and `statusCode` produced by the installed `@openrouter/ai-sdk-provider` across 200-body errors and mid-stream upstream errors.
- **Confidence:** High (for mid-stream `metadata` omission); Medium (for `data.error.code` nesting, depending on the installed `@openrouter/ai-sdk-provider` version)

---

### 5. `src/lib/chat/answer.ts:425-427` — `answer.add(value)` receives raw chunks before `forBrowser(value)` filters them
- **What is wrong:** `forBrowser(value)` strips `providerMetadata` and `citations` and drops `reasoning-*`, `source-*`, `file`, and other provider-added chunks from the live stream, **but `answer.add(value)` is called on the unfiltered `value` first**. With `LANGUAGE_PROVIDER=openrouter` and `reasoning: { effort: "low" }`, `reasoning-*` chunks and OpenRouter `providerMetadata` (`reasoning_details`, thought signatures, upstream provider) are now emitted on chat turns.
- **Concrete scenario:** A chat turn streams under OpenRouter -> live SSE hides reasoning and provider metadata, but if `answer.add` stores chunks/parts without applying the same allowlist/stripping, reloading the chat leaks those reasoning traces or provider metadata to the browser and persists kilobytes of opaque metadata per tool call in the database.
- **What to check:** Inspect `answer.add` (not in diff) to confirm it already allowlists only text and sanitized tool fields and discards `reasoning-*`, `source-*`, `providerMetadata`, and `citations`.
- **Confidence:** Medium

---

### 6. `src/lib/env.ts:43, 55` & `src/lib/ai/index.ts:39-50` — Audio transcription (or other file inputs) on `MODEL_FAST` switches to OpenRouter
- **What is wrong:** `env.ts:43` states that "embeddings and speech stay on Gemini", while `env.ts:55` assigns `MODEL_FAST` to "Summaries, transcription". Under `LANGUAGE_PROVIDER=openrouter`, `models.language.fast` routes through `@openrouter/ai-sdk-provider` instead of `@ai-sdk/google`. OpenRouter's Chat Completions API does not accept all audio MIME types (e.g., `audio/webm`, `audio/ogg`), PDFs, or Gemini File API URIs that `@ai-sdk/google` handles natively, and `fast` also enables `reasoning: { effort: "low" }`.
- **Concrete scenario:** With `LANGUAGE_PROVIDER=openrouter`, a transcription job calls `models.language.fast` with an audio `file` part (e.g., `audio/webm` or `audio/mp4`) -> `@openrouter/ai-sdk-provider` throws an unsupported media error or OpenRouter returns HTTP 400 -> transcription fails (and any 400 is treated as non-retryable `INPUT_REJECTED`).
- **What to check:** Verify whether transcription calls `models.language.fast` (and with what media types/file URLs) or uses a direct Gemini client alongside speech.
- **Confidence:** Medium

---

### 7. `src/lib/ai/openrouter.ts:37-53` — `asJsonOutput` bypasses wrapping for mixed-part `content` tool outputs and alters text format for non-Gemini models
- **What is wrong:**
  1. In `case "content"`, if `output.value` contains any non-text part (e.g., an image/media part alongside text), `texts.length !== output.value.length` returns `output` unchanged, leaving any `{...}` in those text parts exposed to OpenRouter's JSON-extraction truncation bug.
  2. `jsonToolResults` wraps `text` and `error-text` unconditionally for all models in `openRouterModels`. For Gemini this matches `@ai-sdk/google`'s native `{ result }` / `{ error }` wrapper, but for non-Gemini models (e.g., `anthropic/…` supported by `openRouterModelId`), it changes the tool result the model sees from raw text into a JSON-escaped string inside `{"result":"..."}`.
- **Concrete scenario:** A tool returns a `content` result containing both a text passage with `{...}` and an image part -> `asJsonOutput` leaves it unwrapped -> OpenRouter truncates the text passage to the `{...}` object when forwarding to Gemini.
- **What to check:** Check whether any tool returns multimodal `content` outputs (if all tools return plain strings, the `content` gap is currently dormant).
- **Confidence:** Medium
