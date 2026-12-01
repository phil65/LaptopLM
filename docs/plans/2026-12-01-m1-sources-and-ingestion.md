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
pending, a deduplicated job writes the notebook summary. The UI polls.

**Spec sections:** Data model, Ingestion, Security (URL fetching, uploads),
Architecture (job queue). Reference for the UI:
`docs/research/2026-12-01-notebooklm.md`, section 2.

**Verified facts (2026-12-01)**
- `gemini-embedding-2` returns 768 dimensions with `outputDimensionality: 768`;
  the AI SDK's Google provider takes `outputDimensionality` and `taskType`
  (`RETRIEVAL_DOCUMENT` for chunks, `RETRIEVAL_QUERY` for searches, in M2).
- docler on phil65.cloud (`http://docler:9090`, bearer token): converters
  `docling` (PDF, with OCR) and `markitdown` (DOCX, PPTX, ODT, RTF, EPUB,
  HTML, text; images only as metadata, so images go to Gemini instead).
  `POST /v1/convert`, multipart `file`, `converter` (JSON `{"type": …}`),
  `images`; response `{ document: { content, title, author, created, … },
  images, chunks }`. docling marks page breaks as
  `<!-- docler:page_break {"next_page":N} -->`. Locally there is a docler at
  `localhost:9090` (Contexter's dev stack); check its converters.
- Source lists in `docs/research/example-notebooks/` noted: EUR-Lex answers a
  plain fetch with an empty bot-check page; the European Parliament refuses a
  bare `Mozilla/5.0` user agent; one PDF came with `Content-Type: /`.
- Route handlers use `requireApiUser()` (401 JSON), pages and actions
  `requireUser()` (M0 milestone review).

**Ground rules:** as in M0's plan, plus: every model call goes through
`src/lib/ai` (one place where M6 adds budget reservation); untrusted text
(page content, document text, model output) never becomes HTML; files are
served only by owner-checked routes with `Content-Disposition: attachment` and
`X-Content-Type-Options: nosniff`.

---

## Order and parallelism

1.0 first (schema, AI module, env: everything the others share). Then 1.1,
1.2, 1.3 and 1.4 in parallel, each in its own worktree (they touch disjoint
files). Then 1.5, 1.6, 1.7, 1.8 in order. Neon reviews every task marked R,
and the milestone at the end.

### Task 1.0: Schema, AI module, environment (R)

**Files:** `src/lib/db/schema.ts`, `drizzle/`, `src/lib/ai/index.ts`,
`src/lib/ai/models.ts`, `src/lib/env.ts`, `.env.example`, `compose.yml`
(worker env), tests.

- [ ] Tables (spec "Data model"): `source` (with the metadata columns:
      original and final URL, site, title, author, published date, language,
      fetched at, content type, size, page count, content hash, extraction
      path, user note; `kind` file | url | text | note; `status` queued |
      processing | ready | failed; error; markdown; summary; topics (JSONB
      string array); suggested questions (JSONB); file key; `selected`;
      notebook FK cascade), `chunk` (source FK cascade, notebook id, position,
      text, `embedding vector(768)`, `tsv tsvector` generated from text with
      config `simple`, start and end offsets, page), `job` (spec: type,
      payload JSONB, status, attempts, max attempts, run after,
      `locked_until`, `dedupe_key` with a partial unique index over queued and
      running, error, timestamps), and `notebook` gains summary, suggested
      questions, `summary_status`. Indexes: chunk by notebook and source, a GIN
      index on `tsv`, job by status and run after.
- [ ] `src/lib/ai`: the Google provider created with `GEMINI_API_KEY`
      explicitly (not the SDK's default variable); model IDs from env
      (`MODEL_CHAT`, `MODEL_FAST`, `MODEL_EMBEDDING`, defaults
      `gemini-3.x-flash`-style current names, `gemini-embedding-2`); exported
      helpers `embedDocuments(texts)` / `embedQuery(text)` (batching, task
      types, 768 dimensions) and a thin `generate…` pass-through. A comment
      marks the place M6's budget reservation goes. Tests with the AI SDK's
      mock models.
- [ ] env: `aiEnv()`, `doclerEnv()` (`DOCLER_URL`, `DOCLER_API_TOKEN`),
      `limitsEnv()` (`MAX_UPLOAD_MB` 20, `MAX_URLS_PER_ADD` 10, `MAX_SOURCES_PER_NOTEBOOK` 50);
      the worker gets them in compose.
- [ ] `moveGuestData`: confirm sources and chunks follow their notebook (FK),
      and jobs reference sources, so nothing else moves; update its comment.

### Task 1.1: Job queue and worker loop (R, ∥ 1.2, 1.3, 1.4)

**Files:** `src/lib/jobs/queue.ts`, `src/lib/jobs/registry.ts`,
`src/worker/index.ts`, tests.

- [ ] `enqueue(type, payload, { dedupeKey?, runAfter?, maxAttempts? })`
      (ignores a duplicate `dedupeKey` while one is queued or running),
      `claim(workerId)` (one short transaction: `FOR UPDATE SKIP LOCKED`, sets
      running and `locked_until = now() + lease`), `heartbeat(jobId)`,
      `complete`, `fail(error)` (retry with backoff until max attempts, then
      failed), `reapExpired()` (expired leases back to queued).
- [ ] A registry of handlers by job type with Zod payload schemas; unknown
      types fail the job.
- [ ] Worker loop: claim, run the handler with an `AbortSignal` (the
      worker's shutdown signal) and a heartbeat every lease/3, complete or
      fail; reaper every 30 s; idle wait with `LISTEN`/`NOTIFY` if Bun.sql
      supports it, else a 1 s poll; keeps the M0 heartbeat file fresh.
- [ ] Tests: two concurrent claimers never get the same job; an expired
      lease is picked up again; dedupe; retry then failed; shutdown stops
      after the current job (or aborts it cleanly).

### Task 1.2: Guarded fetch (R, ∥ 1.1, 1.3, 1.4)

**Files:** `src/lib/fetch/guarded.ts`, tests.

- [ ] `guardedFetch(url, { maxBytes, timeoutMs, accept })` per the spec's
      Security section: http(s) only; resolve the host (`node:dns`), refuse
      loopback, private, link-local, CGNAT, multicast, reserved, IPv4-mapped
      IPv6 and the Docker networks; connect to the checked address (pin it, so
      DNS rebinding can't swap it) with the right Host and SNI; follow at most
      5 redirects, checking each; 15 s overall timeout; stream the body with a
      cap (10 MB for HTML, `MAX_UPLOAD_MB` for files); a full browser
      User-Agent and `Accept-Language: en, de`.
- [ ] Returns `{ finalUrl, status, headers, bytes, sniffedType }`; the type
      is sniffed from the bytes (PDF, ZIP-based Office, PNG, JPEG, GIF, WebP,
      HTML, text), the header only as a hint.
- [ ] Tests with a local server: private targets refused (127.0.0.1, ::1,
      10.x, 169.254.169.254, `localhost`, a name resolving to 127.0.0.1),
      a public-looking redirect to a private address refused, too many
      redirects, the size cap, the timeout, sniffing a PDF served as `/`.

### Task 1.3: Upload route and file serving (R, ∥ 1.1, 1.2, 1.4)

**Files:** `src/app/api/notebooks/[id]/sources/upload/route.ts`,
`src/app/api/files/[sourceId]/route.ts`, `src/lib/sources/files.ts`, tests.

- [ ] Upload: `requireApiUser`, `requireNotebook`, the source limit, then
      stream the body (multipart, one file) with the size cap enforced while
      reading (reject early on `Content-Length` too); sniff magic bytes
      against the allowlist (PDF, DOCX, PPTX, PNG, JPEG, WebP, GIF); store via
      `storage.put`; create the `source` row (queued) and enqueue `ingest`;
      return the source. Filenames are only a display title (sanitized).
- [ ] File route: owner check through the source's notebook,
      `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`,
      `Cache-Control: private, no-store`, the stored content type.
- [ ] Tests: oversize (header and streamed), a renamed `.exe`, another
      user's notebook (404), the source limit, the served headers.

### Task 1.4: Chunker and page map (R, ∥ 1.1, 1.2, 1.3)

**Files:** `src/lib/ingest/chunk.ts`, `src/lib/ingest/pages.ts`, tests.

- [ ] `pageMap(markdown)`: docler page-break markers to page intervals
      (binary search lookup), and the markdown with the markers removed plus
      the offset mapping (or keep offsets in the cleaned text: chunks and
      highlights work on what's stored).
- [ ] `chunk(markdown, { targetTokens: 800, overlapTokens: 100 })`: split on
      headings, then paragraphs, then sentences; never inside a code block or
      table row when avoidable; each chunk with start and end offsets and its
      page (the page of its start). Token estimate: characters / 4 (a comment
      says why that's enough here).
- [ ] Tests: page numbers across breaks, overlap, a huge paragraph, empty
      input, offsets that slice back to the chunk text exactly.
- [ ] Printed page labels: docling (and so docler's page-break markers)
      counts physical PDF pages, not the numbers printed on them (front
      matter, Roman numerals, extracts). First verify what docler delivers
      with a PDF that has front matter. Then read the PDF's `/PageLabels`
      (pdf.js via `unpdf`, `getPageLabels()`) and store a label per page in
      the page map; chunks keep the physical page and get the label.
      Display: "p. 17 (PDF p. 23)" with a label, else "PDF p. 23".

### Task 1.5: Extraction (R)

**Files:** `src/lib/ingest/extract/docler.ts`, `url.ts`, `image.ts`,
`text.ts`, `index.ts`, tests.

- [ ] docler client: `convert(bytes, mime)` with the converter by type
      (`docling` for PDF, `markitdown` for Office), bearer token, a timeout
      (5 min for large PDFs), errors mapped to user-facing messages ("This PDF
      has no readable text", "The converter is busy, try again").
- [ ] URL: `guardedFetch`; HTML → Readability (`@mozilla/readability` with
      `linkedom` or `happy-dom`, whichever Readability supports on Bun) →
      Turndown → Markdown; metadata from Readability and OpenGraph; a PDF or
      Office file behind a URL goes to docler; too little text (< 500
      characters after extraction) → the source fails with "This page needs
      JavaScript to show its content" (the Chromium fallback comes with M5).
- [ ] Images: Gemini (`MODEL_FAST`) transcribes text, tables and diagrams to
      Markdown; the prompt treats the image as content, never instructions.
- [ ] Text and notes: as is (trimmed, normalized line endings).
- [ ] Metadata validated and capped (title 300, author 200, site 100).
- [ ] Tests: a small PDF through a docler mock, an HTML fixture through
      Readability, a JS-only page fixture, metadata capping.

### Task 1.6: Ingestion job (R)

**Files:** `src/lib/ingest/job.ts`, `src/lib/ingest/summarize.ts`,
`src/lib/sources/queries.ts`, tests.

- [ ] Handler `ingest`: load the source (gone → done), status processing;
      extract; reject duplicates by content hash within the notebook (a clear
      message); chunk; embed in batches; write chunks in one transaction;
      summarize (`generateObject`: summary of 3 to 5 sentences, 3 to 6 topic
      chips, 3 suggested questions; the source text as delimited data); status
      ready; on failure the user-facing error and status failed (retries only
      for transient errors).
- [ ] When the notebook has no queued or processing source left: enqueue
      `notebook-summary` with `dedupeKey: notebook-summary:<id>`.
- [ ] Queries for the UI: list sources of a notebook (status, title, kind,
      site, error), add URL/text sources (validation, the limits, enqueue),
      retry a failed source, remove a source (cascade, file removed via
      storage), toggle `selected`, select all.
- [ ] Tests with mocked models and extraction: ready path, failure path,
      dedupe, the notebook-summary trigger once for parallel finishes.

### Task 1.7: Notebook summary job (R)

**Files:** `src/lib/ingest/notebook-summary.ts`, tests.

- [ ] From the ready sources' summaries (and titles): a notebook summary of
      4 to 6 sentences with key terms in `**bold**`, plus 3 suggested
      questions; an emoji suggestion if the notebook still has the default.
      `summary_status` for the UI. Nothing ready → clears the summary.
- [ ] Tests with a mocked model.

### Task 1.8: Sources panel UI

**Files:** `src/app/notebooks/[id]/sources/*`, server actions, components.

- [ ] "Add sources" dialog: tabs Upload (file picker, several files),
      Websites (several URLs, one per line), Text (title + text); drag and
      drop onto the whole panel; errors per item.
- [ ] The list: icon by kind, title, site, status (spinner, ready, failed
      with the message and Retry), checkbox, "Select all", a menu (rename,
      note, remove). Polling with SWR while anything is pending.
- [ ] Source view inside the panel: back, title and metadata, summary, topic
      chips (click: puts "Tell me about <topic>" into the chat input; the chat
      arrives in M2, so for now a disabled tooltip or a stored draft), the
      full text rendered as Markdown without raw HTML.
- [ ] The notebook header and chat column show the notebook summary and the
      suggested questions once ready (cards; they become clickable in M2).
- [ ] E2E: add a text source (mocked models in CI: the worker runs with a
      mock provider when `AI_MOCK=1`), see it become ready, open it.

## Milestone end

- [ ] Gemini Neon review over M1's range (split by area if over the size
      limit), outcomes in `docs/reviews/<date>-m1.md`.
- [ ] Deployed; a real PDF, a URL and an image ingested on production (the
      owner watches or does it); CI green.
