# Review: embeddings through OpenRouter (2026-12-02)

- What: commit `5773c3b` (`EMBEDDING_PROVIDER` in `src/lib/env.ts`, the
  OpenRouter embedding model in `src/lib/ai/openrouter.ts`, its choice in
  `createModels`, the embeddings' settlement with OpenRouter's cost in
  `src/lib/ai/metered.ts`), fixes in the commit after it.
- Reviewer: Gemini 4 Neon (high), range `01b986b..5773c3b` with the
  repository, 517 s. Focus: the 768 dimensions, batching, the cost
  settlement, the env default, a query and stored chunks from different
  models or sizes.
- Triage: Claude (Opus 5.5, the implementer); claims checked against
  `@openrouter/ai-sdk-provider` 3.1.0 (`dist/index.js`) and `ai` 7.

## Measurement (before the code)

The same three texts (a query, a passage that answers it, an unrelated
passage) embedded by `gemini-embedding-2` five ways, 2026-12-02:

| Variant | Query→passage cosine (match, unrelated) |
| --- | --- |
| Gemini, 768, task types as the app sends them (`RETRIEVAL_QUERY` / `RETRIEVAL_DOCUMENT`) | 0.8044, 0.5438 |
| Gemini, 768, no task type | 0.8044, 0.5438 |
| OpenRouter, `dimensions: 768` | 0.8044, 0.5438 |
| Gemini, 3072 (no size) | 0.7865, 0.5378 |
| OpenRouter, no size | 0.7865, 0.5378 |

- Gemini's vectors (with the app's task types) and OpenRouter's at 768: cosine
  1.000000000 for each of the three texts, largest difference per component 0:
  bit-identical. The ranking is the same. The stored chunks stay valid; no
  re-embedding.
- gemini-embedding-2 ignores the task type (identical with and without), so
  OpenRouter having no field for it costs nothing. The 768 vectors are the
  first 768 components of the 3072 ones, normalized (cosine 1 on that prefix).
- OpenRouter honours `dimensions` (768 back, norm 1) although its models API
  lists no supported parameters; it serves the model through Google AI Studio
  and reports the billed cost in `usage.cost` ($0.20 per million tokens, the
  table's price).
- Batches: OpenRouter passes the inputs to Gemini's `batchEmbedContents`: 100
  work, 101 and 251 are refused with a 400 ("at most 100 requests can be in
  one batch"). The provider sets no `maxEmbeddingsPerCall`, so `embedMany`
  would send all of an upload's chunks in one request: the wrapper sets 100.
- Through the app's own code (`createModels` with `LANGUAGE_PROVIDER=openrouter`,
  a recording meter): 120 chunks went as 100 + 20, the query as 1; 768
  dimensions, unit length; each call settled with OpenRouter's cost.

## How the findings were handled

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | Switching the provider mixes task-typed and untyped vectors when `MODEL_EMBEDDING=gemini-embedding-001` (task types matter there, OpenRouter can't pass them), while the env comment and `.env.example` say a switch needs no re-embedding | Fixed (docs): true for gemini-embedding-001, not for the default gemini-embedding-2 (measured above). The comment in `env.ts` and `.env.example` now scope the claim to gemini-embedding-2 and say a switch with 001 means re-embedding, as changing the model does. No guard in code: changing `MODEL_EMBEDDING` itself already needs re-embedding and isn't guarded either |
| 2 | The provider maps OpenRouter's `data` in wire order, ignoring each item's `index` | Fixed: confirmed (`responseValue.data.map((item) => item.embedding)`). Measured answers come in order (0..99), but the API's contract is the index. The wrapper reorders by `index` when the indexes name each input once (`inInputOrder`; tests: a reversed answer comes back in input order, malformed indexes leave it as it is; the first failed before the fix) |
| 3 | An error OpenRouter answers with 200 and `{ error: { code, message } }` fails the embedding model's schema: an `APICallError` without `data`, so the budget charges the estimate (not 0) and the jobs see no status | Fixed: confirmed (the chat model checks for `error` and sets `data`, the embedding model doesn't). The wrapper rethrows such an error with the envelope in `data`, as the chat model does, so `failedSettlement` and `modelFailure` read the code (test: a 200 with code 402 settles at 0 and carries `data.code`; failed before the fix) |

Checked beyond the findings: the metering wraps the OpenRouter wrapper (a
refused reservation stops the call before the request; every batch reserves
and settles alone); `unitVector` still checks the size of every answer, so a
provider that ignored `dimensions` would fail at the embed, not at the insert.

## Gemini's report

1. **[src/lib/ai/index.ts:55-58](file:///home/phil65/dev/.laptoplm-worktrees/embeddings/src/lib/ai/index.ts#L55-L58), [src/lib/ai/index.ts:208-245](file:///home/phil65/dev/.laptoplm-worktrees/embeddings/src/lib/ai/index.ts#L208-L245), [src/lib/env.ts:64-68](file:///home/phil65/dev/.laptoplm-worktrees/embeddings/src/lib/env.ts#L64-L68)** — Switching `EMBEDDING_PROVIDER` (or `LANGUAGE_PROVIDER`, which it defaults to) silently mixes task-typed and untyped embeddings if `MODEL_EMBEDDING` is set to a task-type-sensitive model like `gemini-embedding-001`.
   - **What is wrong:** `env.ts:65-67` and `.env.example:47-48` state that `google` and `openrouter` produce the same vectors so the provider can be switched without re-embedding. That holds for the default `gemini-embedding-2` (which ignores `taskType`), but `gemini-embedding-001`—explicitly priced in `src/lib/usage/prices.ts:39` and noted in `src/lib/ai/index.ts:158, 209`—applies `taskType: "RETRIEVAL_DOCUMENT"` / `"RETRIEVAL_QUERY"` on `google`, whereas OpenRouter has no `taskType` field and embeds without one. Nothing guards against switching providers when `MODEL_EMBEDDING` is not `gemini-embedding-2`.
   - **Scenario:** An instance configured with `MODEL_EMBEDDING=gemini-embedding-001` ingests sources with `LANGUAGE_PROVIDER=google` (chunks stored with `RETRIEVAL_DOCUMENT`), then switches `LANGUAGE_PROVIDER=openrouter` (or `EMBEDDING_PROVIDER=openrouter`). `embedQuery` now embeds queries without `RETRIEVAL_QUERY` (and new chunks without `RETRIEVAL_DOCUMENT`), producing vectors from a different subspace than the stored chunks and degrading vector ranking without any error.
   - **Confidence:** medium

2. **[src/lib/ai/openrouter.ts:115-129](file:///home/phil65/dev/.laptoplm-worktrees/embeddings/src/lib/ai/openrouter.ts#L115-L129)** — OpenRouter batch embedding responses are mapped in wire order without checking or sorting by `data[i].index`.
   - **What is wrong:** `@openrouter/ai-sdk-provider`'s `OpenRouterEmbeddingModel.doEmbed` (`node_modules/@openrouter/ai-sdk-provider/dist/index.js:5509-5513, 5558`) parses `index` in `openrouterEmbeddingDataSchema` and retains the parsed payload in `response.body`, but constructs `embeddings` with `responseValue.data.map((item) => item.embedding)` without ordering by `item.index`. OpenAI's `/embeddings` wire format (which OpenRouter implements) uses `index` to identify each input position and does not guarantee wire order. `openRouterEmbeddingModel` wraps `doEmbed` via `wrapEmbeddingModel`, so it could verify/reorder against `response.body`, but currently passes the array through untouched.
   - **Scenario:** On a multi-chunk `embedDocuments` batch (`values: [chunk0, chunk1]`), OpenRouter (e.g. via a non-Google `MODEL_EMBEDDING` or a sharded upstream) returns `data: [{ index: 1, embedding: vec1 }, { index: 0, embedding: vec0 }]`. `embedDocuments` returns `[vec1, vec0]` instead of `[vec0, vec1]`, silently storing each chunk with another chunk's vector in `chunk.embedding`.
   - **Confidence:** low *(Gemini's `batchEmbedContents` returns positional arrays, so `google/gemini-embedding-2` is normally returned in input order)*

3. **[src/lib/ai/metered.ts:165-172](file:///home/phil65/dev/.laptoplm-worktrees/embeddings/src/lib/ai/metered.ts#L165-L172), [src/lib/ingest/model-failure.ts:34-42](file:///home/phil65/dev/.laptoplm-worktrees/embeddings/src/lib/ingest/model-failure.ts#L34-L42)** — OpenRouter HTTP 200 error bodies on `/api/v1/embeddings` leave `APICallError.data` undefined, bypassing `failedSettlement`'s unbilled-error check and `modelFailure`'s status classification.
   - **What is wrong:** Unlike `OpenRouterChatLanguageModel` (`node_modules/@openrouter/ai-sdk-provider/dist/index.js:4373-4386`), which includes `OpenRouterErrorResponseSchema` in its 200 response schema and sets `APICallError.data = errorData`, `OpenRouterEmbeddingModel` (`dist/index.js:5514-5553`) passes `OpenRouterEmbeddingResponseSchema` directly to `createJsonResponseHandler` (`dist/index.js:3122-3131`). When an HTTP 200 body contains `{ "error": { "code": ..., "message": ... } }`, schema validation fails and throws `APICallError({ message: "Invalid JSON response", statusCode: 200, responseBody, data: undefined })`. Both `failedSettlement` (`bodyCode(error.data)`) and `modelFailure` (`errorCode(cause.data)`) only inspect `error.data`, never `error.responseBody`.
   - **Scenario:** OpenRouter responds to `/api/v1/embeddings` with HTTP 200 `{ "error": { "code": 402, "message": "Insufficient credits" } }` (or `502`). `failedSettlement` sees `statusCode: 200` and `bodyCode(undefined) === undefined`, so it charges the full batch `estimate` against the daily budget and user share instead of `$0`, and `modelFailure` treats the `402` as a generic transient `busy` failure (`report: false`) instead of `UNAVAILABLE` (`report: true`).
   - **Confidence:** low *(non-streaming `/embeddings` is much less likely than `/chat/completions` to emit 200-body errors, and a 100-chunk batch's estimate is small)*
