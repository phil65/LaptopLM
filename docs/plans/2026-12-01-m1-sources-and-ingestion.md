# M1: sources and ingestion, implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use
> superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task by task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** a user adds sources to a notebook (upload a PDF, DOCX, PPTX or
image; one or several URLs; pasted text; drag and drop onto the panel), each
becomes "ready" with a summary, topic chips and suggested questions, and the
notebook gets its own summary and suggested questions. Deployed.

**Architecture:** the app stores the upload (or the URL or text) and enqueues
an ingestion job; the worker claims it from the `job` table, extracts Markdown
(docler for files, guarded fetch + Readability for URLs, Gemini for images),
chunks with page numbers, embeds (`gemini-embedding-2`, 768 dimensions),
summarizes, and marks the source ready. When nothing in the notebook is
pending, a deduplicated job writes the notebook summary. The UI polls. Untrusted
Markdown is rendered by one safe renderer, under a Content Security Policy.

**Spec sections:** Data model, Ingestion, Security (URL fetching, uploads,
rendering), Architecture (job queue). Reference for the UI:
`docs/research/2026-12-01-notebooklm.md`, section 2.

**Verified facts (2026-12-01)**
- `gemini-embedding-2` returns 768 dimensions with `outputDimensionality: 768`
  (tested live). In the AI SDK both options go into
  `providerOptions.google` on `embed`/`embedMany`: `outputDimensionality`, and
  `taskType` (`RETRIEVAL_DOCUMENT` for chunks, `RETRIEVAL_QUERY` for searches
  in M2).
- Model IDs available today: `gemini-3.8-flash` (default for chat and
  generation), `gemini-3.5-flash-lite` (fast and cheap: summaries,
  transcription), `gemini-embedding-2`, `gemini-3.8-flash-tts` (M4),
  `gemini-nano-banana-2.1` (M5). Defaults in env, overridable.
- AI SDK 7.0.187 exports both `generateObject` and `generateText` with
  `Output.object({ schema })`; use the latter unless its docs in
  `node_modules/ai` say otherwise.
- docler on phil65.cloud (`http://docler:9090`, bearer token): converters
  `docling` (PDF, with OCR) and `markitdown` (DOCX, PPTX, ODT, RTF, EPUB,
  HTML, text; images only as metadata, so images go to Gemini instead).
  `POST /v1/convert`, multipart `file`, `converter` (JSON `{"type": …}`),
  `images`; response `{ document: { content, title, author, created, … },
  images, chunks }`. docling marks page breaks as
  `<!-- docler:page_break {"next_page":N} -->` with physical page numbers.
  Up to 2.5.2 docler counted docling's breaks instead of reading their page
  numbers, so pages after a blank one were numbered too low (found in task
  1.4); fixed in docler 2.5.3, which runs on phil65.cloud since 2026-12-01
  (a 7-page PDF with a blank page gives markers 1 to 7).
  Locally there is a docler at `localhost:9090` (Contexter's dev stack).
- Bun 1.4.5 supports `sql.listen`/`sql.notify` (`bun-types/sql.d.ts`).
- Source lists in `docs/research/example-notebooks/` noted: EUR-Lex answers a
  plain fetch with an empty bot-check page; the European Parliament refuses a
  bare `Mozilla/5.0` user agent; one PDF came with `Content-Type: /`.

**Prerequisites from M0's milestone fixes** (they land before M1 starts):
`requireApiUser()` (401 JSON for route handlers), the worker heartbeat file
and its compose healthcheck, empty env strings treated as unset, `error.tsx`
boundaries, the image built once in `deploy.sh`.

**Ground rules:** as in M0's plan, plus: every model call goes through
`src/lib/ai` (one place where M6 adds budget reservation); untrusted text
(page content, document text, model output) is rendered only through the safe
renderer (task 1.9) and never becomes HTML; untrusted text enters prompts as
delimited data; files are served only by owner-checked routes with
`Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.

---

## Order and parallelism

1. **1.0** (schema, AI module, sniffing, env, storage types: everything the
   others share).
2. **1.1 ∥ 1.2 ∥ 1.4**, each in its own worktree (disjoint files).
3. **1.3** after 1.1 (it enqueues jobs). **1.9** can run alongside 1.3.
4. **1.5, 1.6, 1.7, 1.8** in order.

Neon reviews every task marked R, and the milestone at the end.

### Task 1.0: Schema, AI module, sniffing, environment (R)

**Files:** `src/lib/db/schema.ts`, `drizzle/`, `src/lib/db/index.ts`
(a `listen` helper), `src/lib/ai/*`, `src/lib/sniff.ts`,
`src/lib/storage/index.ts` (types), `src/lib/env.ts`, `.env.example`,
`compose.yml` (worker env), tests.

- [ ] Tables (spec "Data model"):
  - `source`: the metadata columns (original and final URL, site, title,
    author, published date, language, fetched at, content type, size, page
    count, content hash, extraction path, user note), `kind` file | url |
    text | note, `status` queued | processing | ready | failed, error,
    markdown, summary, topics (JSONB string array), suggested questions
    (JSONB), file key, `selected`, notebook FK cascade.
  - `chunk`: source FK cascade, notebook id, position (unique with the
    source), text, `embedding vector(768)`, `tsv tsvector` generated from the
    text with config `simple`, start and end offsets (in the stored,
    cleaned Markdown), page (null without page breaks) and page label.
  - `job`: type, payload JSONB, status, attempts, max attempts, run after,
    `locked_until`, `locked_by` (a lease token: fencing), `dedupe_key` with a
    partial unique index over **queued** jobs only (a job already running
    must not swallow a newer request), error, timestamps.
  - `notebook` gains summary, suggested questions, `summary_status`.
  - Indexes: chunk by notebook and source, GIN on `tsv`, job by status and
    run after.
- [ ] `src/lib/ai`: the Google provider created with `GEMINI_API_KEY`
      explicitly; model IDs from env (`MODEL_CHAT`/`MODEL_GENERATE`
      `gemini-3.8-flash`, `MODEL_FAST` `gemini-3.5-flash-lite`,
      `MODEL_EMBEDDING` `gemini-embedding-2`); `embedDocuments(texts)` and
      `embedQuery(text)` (batching, task types and dimensions via
      `providerOptions.google`); thin pass-throughs for text and structured
      generation; a comment marks where M6's budget reservation goes.
      `AI_MOCK=1` switches every model to the AI SDK's mock models with
      deterministic output (for E2E and local runs without a key); refused
      when `NODE_ENV=production`. Tests with the mock models.
- [ ] `src/lib/sniff.ts` (shared by guarded fetch, uploads and extraction):
      detect PDF, PNG, JPEG, WebP, GIF, HTML, plain text and ZIP from the
      bytes; for ZIP, read the central directory and accept only OOXML with
      `[Content_Types].xml` plus `word/document.xml` (DOCX) or
      `ppt/presentation.xml` (PPTX); refuse more than 5,000 entries or more
      than 200 MB uncompressed in total (zip bombs). Tests with fixtures,
      including a renamed `.jar` and a zip bomb header.
- [ ] Storage: add `webp`, `gif`, `docx`, `pptx` to the stored types (check
      the existing list).
- [ ] env: `aiEnv()`, `doclerEnv()` (`DOCLER_URL`, `DOCLER_API_TOKEN`),
      `limitsEnv()` (`MAX_UPLOAD_MB` 20, `MAX_URLS_PER_ADD` 10,
      `MAX_SOURCES_PER_NOTEBOOK` 50); compose passes them to the worker.
- [ ] `src/lib/db`: a `listen(channel, handler)` helper over Bun.sql's
      `listen`, so the job queue doesn't touch `Bun.sql` itself.
- [ ] `moveGuestData`: sources and chunks follow their notebook (FK), jobs
      reference sources; update its comment.

### Task 1.1: Job queue and worker loop (R, ∥ 1.2, 1.4)

**Files:** `src/lib/jobs/queue.ts`, `src/lib/jobs/registry.ts`,
`src/worker/index.ts`, `compose.yml` (`stop_grace_period`), tests.

- [ ] `enqueue(type, payload, { dedupeKey?, runAfter?, maxAttempts? })`:
      ignores the request only if an identical `dedupeKey` is still
      **queued**; sends `NOTIFY jobs`.
- [ ] `claim(workerId)`: one short transaction (`FOR UPDATE SKIP LOCKED`),
      sets running, `locked_until = now() + lease` and a fresh `locked_by`
      token; returns the job with its token.
- [ ] `heartbeat`, `complete`, `fail`, `release` all take the token and
      change the row only `WHERE id = … AND locked_by = token`: a worker that
      lost its lease can't touch a job someone else now runs.
- [ ] `fail(error, { retryable })`: retry with backoff until max attempts,
      then failed; `release(job)` (on shutdown) puts it back to queued
      **without** counting an attempt.
- [ ] `reapExpired()`: expired leases back to queued (an attempt counted),
      run every 30 s, row by row.
- [ ] The queued-only dedupe index (task 1.0's review): a retry or a reaped
      job going back to queued collides (`23505`) when a newer job with the
      same `dedupe_key` is already queued. Then the old job is superseded
      (status done, a note in `error`), not retried: the queued one does the
      same work with fresher data. Tested.
- [ ] A registry of handlers by job type with Zod payload schemas; unknown
      types fail the job.
- [ ] Worker loop: claim; run the handler with an `AbortSignal` (shutdown)
      and a heartbeat every lease/3; complete, fail or (aborted by shutdown)
      release. Idle: wait for `NOTIFY` **or** a 5 s timer, whichever comes
      first (delayed retries and reaped jobs send no notification). The
      heartbeat file (compose healthcheck: older than 30 s is unhealthy) is
      touched by a timer every 10 s, also while a long job runs (a 5 min PDF
      conversion must not make the worker unhealthy), and the timer stops if
      the loop itself is stuck (e.g. it checks a loop tick). Compose: `stop_grace_period: 30s`; on SIGTERM the
      worker aborts the running job, releases it and exits within that.
- [ ] Tests: two concurrent claimers never get the same job; a stale worker
      can't complete a job after it was reclaimed; an expired lease is picked
      up again; dedupe while queued, but a new job while one is running;
      retry, then failed; release on shutdown keeps the attempt count; a
      delayed job runs without a notification.

### Task 1.2: Guarded fetch (R, ∥ 1.1, 1.4)

**Files:** `src/lib/fetch/guarded.ts`, tests.

- [ ] Built on `node:http`/`node:https` with a custom `lookup` (works on Bun
      and Node; no proxy environment variables are honoured): resolve the
      host with `dns.lookup(host, { all: true })`, refuse if **any** address
      is in a blocked range, connect to the checked address (so DNS rebinding
      can't swap it) with the original Host header and SNI.
- [ ] Blocked: loopback, `0.0.0.0/8`, `::/128`, private (10/8, 172.16/12,
      192.168/16), link-local (169.254/16, fe80::/10), CGNAT (100.64/10), ULA
      (fc00::/7), multicast, reserved and documentation ranges, IPv4-mapped
      IPv6 (checked as IPv4), NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, and the
      Docker networks. A literal IP in the URL is checked the same way.
- [ ] http(s) only; at most 5 redirects, each `Location` resolved against the
      current URL and checked again; 15 s overall timeout; a full browser
      User-Agent and `Accept-Language: en, de`.
- [ ] The size cap is decided after the first bytes: sniff them
      (`src/lib/sniff.ts`), then 10 MB for HTML and text, `MAX_UPLOAD_MB` for
      PDF, Office and images, anything else refused.
- [ ] Returns `{ finalUrl, status, headers, bytes, type }`.
- [ ] Tests: the address policy as a pure function (every range above); the
      transport tested through an injectable resolver and policy (a test-only
      seam passed as an argument, not a production flag), against a local
      server: redirect to a blocked address refused, too many redirects, the
      cap per type, the timeout, a PDF served as `Content-Type: /`.

### Task 1.3: Upload route and file serving (R, after 1.1)

**Files:** `src/app/api/notebooks/[id]/sources/upload/route.ts`,
`src/app/api/files/[sourceId]/route.ts`, `src/lib/sources/files.ts`, tests.

- [ ] Upload: `requireApiUser`, `requireNotebook`; stream the body
      (multipart, one file per request) with the size cap enforced while
      reading (and early on `Content-Length`) into a temporary file; validate
      with `src/lib/sniff.ts` (the allowlist, the OOXML check); then, in one
      transaction that locks the notebook row, check the source limit and
      insert the `source` (queued) and its `ingest` job; store the file via
      `storage.put` before the commit and remove it if anything fails. The
      filename is only a sanitized display title. Concurrent uploads can't
      exceed the limit (the lock).
- [ ] File route: owner check through the source's notebook,
      `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`,
      `Cache-Control: private, no-store`, the stored content type.
- [ ] Tests: oversize (header and streamed), a renamed `.jar` as `.pptx`, a
      zip bomb, another user's notebook (404), five parallel uploads at 48 of
      50 sources (exactly two succeed), the served headers, a failed insert
      leaves no file.

### Task 1.4: Chunker and page map (R, ∥ 1.1, 1.2)

**Files:** `src/lib/ingest/chunk.ts`, `src/lib/ingest/pages.ts`, tests.

- [ ] `pageMap(markdown)`: removes docler's page-break markers and returns
      the cleaned Markdown plus page intervals **in the cleaned text's
      coordinates** (binary search lookup); no markers → no pages (`page`
      null for URLs, text, DOCX, images).
- [ ] `chunk(cleaned, pages, { targetTokens: 800, overlapTokens: 100 })`:
      split on headings, then paragraphs, then sentences; avoid splitting a
      code block or table; each chunk with start and end offsets (so
      `cleaned.slice(start, end) === chunk.text`) and the page of its start.
      Token estimate: characters / 4 (a comment says why that's enough here).
- [ ] Printed page labels: docling counts physical PDF pages, not the
      numbers printed on them. First verify what docler delivers with a PDF
      that has front matter. Then read the PDF's `/PageLabels` (pdf.js via
      `unpdf`, `getPageLabels()`) and store a label per page; chunks keep the
      physical page and get the label. Display (M2): "p. 17 (PDF p. 23)" with
      a label, else "PDF p. 23".
- [ ] Tests: page numbers across breaks, overlap, a huge paragraph, empty
      input, offsets slicing back exactly, null pages without markers, labels.

### Task 1.9: Safe Markdown renderer and CSP (R, alongside 1.3)

(Moved from M2: M1 already renders untrusted Markdown.)

**Files:** `src/components/markdown.tsx`, `next.config.ts` or `src/proxy.ts`
(headers), tests.

- [ ] One component renders all untrusted Markdown (sources, summaries,
      later answers and notes): no raw HTML (react-markdown without
      `rehype-raw`, or equivalent), links only http(s) and `mailto:` with
      `rel="noopener noreferrer nofollow"` and `target="_blank"`, images only
      from our own origin (others rendered as their alt text, never loaded),
      no `javascript:`/`data:` URLs.
- [ ] Content Security Policy for every page: `default-src 'self'`,
      `img-src 'self' data: blob:`, `script-src 'self'` with Next.js's nonce
      (read Next 16's CSP guide in `node_modules/next/dist/docs/`), `style-src
      'self' 'unsafe-inline'` only if Next/Tailwind need it, `connect-src
      'self'`, `frame-ancestors 'none'`, `object-src 'none'`, `base-uri
      'self'`; plus `Referrer-Policy: strict-origin-when-cross-origin` and
      `X-Content-Type-Options: nosniff`.
- [ ] Tests: a hostile Markdown fixture (raw `<script>`, `<img onerror>`, an
      external image with a query, `javascript:` and `data:` links) renders
      to nothing dangerous; the E2E checks the CSP header and that the app
      still works under it (no console CSP errors).

### Task 1.5: Extraction (R)

**Files:** `src/lib/ingest/extract/docler.ts`, `url.ts`, `image.ts`,
`text.ts`, `index.ts`, tests.

- [ ] docler client: `convert(bytes, type)` with the converter by type
      (`docling` for PDF, `markitdown` for DOCX/PPTX), bearer token, a 5 min
      timeout, errors mapped to user-facing messages ("This PDF has no
      readable text", "The converter is busy, try again").
- [ ] URL: `guardedFetch`, then by the sniffed type: HTML → Readability over
      **linkedom** (a plain DOM parser: no script execution, no resource
      loading; never happy-dom or jsdom with scripts) → Turndown → Markdown,
      with a Turndown rule that turns images into their alt text; plain text
      and Markdown as is; PDF and Office → docler; images → Gemini.
      Metadata from Readability and OpenGraph. Too little text (< 500
      characters) → failed with "This page needs JavaScript to show its
      content" (the Chromium fallback comes with M5).
- [ ] Images (uploaded or from a URL): Gemini (`MODEL_FAST`) transcribes
      text, tables and diagrams to Markdown; the prompt treats the image as
      content, never instructions.
- [ ] Text and notes: as is (trimmed, normalized line endings).
- [ ] Metadata validated and capped (title 300, author 200, site 100).
- [ ] Tests: a small PDF through a docler mock, HTML fixtures (an article, a
      JS-only page, a page with `<script>` and external images), a text URL,
      metadata capping.

### Task 1.6: Ingestion job (R)

**Files:** `src/lib/ingest/job.ts`, `src/lib/ingest/summarize.ts`,
`src/lib/sources/queries.ts`, `src/lib/notebooks/queries.ts`
(`deleteNotebook`), tests.

- [ ] Handler `ingest` (idempotent, a retry must not duplicate anything):
      load the source (gone → done); status processing; extract; reject a
      duplicate by content hash among the notebook's **other, non-failed**
      sources; chunk; embed in batches; then one transaction that locks the
      source row (`FOR UPDATE`; gone → done, nothing written), deletes the
      source's existing chunks, inserts the new ones and sets the metadata;
      summarize (`Output.object`: summary of 3 to 5 sentences, 3 to 6 topic
      chips, 3 suggested questions; the text as delimited data); status
      ready. Failure: the user-facing error, status failed; retries only for
      transient errors.
- [ ] The notebook summary is triggered (`enqueue('notebook-summary',
      { notebookId }, { dedupeKey: 'notebook-summary:<id>' })`) whenever a
      source becomes ready, fails permanently or is removed, and no source of
      the notebook is queued or processing any more.
- [ ] Queries for the UI: list sources (status, title, kind, site, error),
      add URL and text sources (validation, the limits under the notebook
      lock, enqueue), retry a failed source, remove a source (rows cascade;
      its file removed via storage after the commit), toggle `selected`,
      select all.
- [ ] `deleteNotebook` collects the notebook's file keys, deletes the
      notebook, then removes the files.
- [ ] From task 1.3's review: text and URL sources lock the notebook row
      (`FOR UPDATE`) for the source limit, like uploads; `deleteNotebook` locks
      the notebook row first, so an upload committing at the same time either
      finishes before (its file is then collected) or fails; `fileResponse`
      serves only sources of kind `file`.
- [ ] Tests with mocked models and extraction: ready path, failure path,
      retry after a late failure (no duplicate chunks, no self-duplicate),
      a source deleted mid-job (nothing written, no error), the summary
      trigger for ready, failed and removed, deleting a notebook removes its
      files.

### Task 1.7: Notebook summary job (R)

**Files:** `src/lib/ingest/notebook-summary.ts`, tests.

- [ ] Notebook gone → done. From the ready sources' summaries and titles,
      each as delimited data: a notebook summary of 4 to 6 sentences with key
      terms in `**bold**`, 3 suggested questions, and an emoji suggestion if
      the notebook still has the default. Writes only if the notebook still
      exists (in the same transaction). Nothing ready → clears the summary.
      `summary_status` for the UI.
- [ ] Tests with a mocked model, including a notebook deleted mid-job.

### Task 1.8: Sources panel UI (R: it renders untrusted content)

**Files:** `src/app/notebooks/[id]/sources/*`, server actions, components,
`scripts/e2e.ts`, `playwright.config.ts`, `e2e/sources.e2e.ts`.

- [ ] "Add sources" dialog: tabs Upload (several files, uploaded one per
      request), Websites (several URLs, one per line, up to
      `MAX_URLS_PER_ADD`), Text (title and text); drag and drop onto the whole
      panel; errors per item.
- [ ] The list: icon by kind, title, site, status (spinner, ready, failed
      with the message and Retry), checkbox, "Select all", a menu (rename,
      note, remove). Polling with SWR while anything is pending.
- [ ] Source view inside the panel: back, title and metadata, summary, topic
      chips (in M1 a click copies "Tell me about <topic>" into a stored draft
      for M2's chat input), the full text through the safe renderer (1.9).
- [ ] The chat column shows the notebook summary (safe renderer) and the
      suggested questions as cards (clickable from M2).
- [ ] E2E: `scripts/e2e.ts` also starts the worker (`bun --preload
      ./src/bun-preload.ts src/worker/index.ts`) against the run's database
      with `AI_MOCK=1` and the run's `STORAGE_DIR`, and stops it afterwards;
      the test adds a text source, sees it become ready, opens it, and checks
      the summary appears.

## Milestone end

- [ ] Gemini Neon review over M1's range (split by area if over the size
      limit), outcomes in `docs/reviews/<date>-m1.md`.
- [ ] Deployed; a real PDF, a URL and an image ingested on production (the
      owner watches or does it); CI green.
