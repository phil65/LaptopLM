# Review: M1 milestone, server side (2026-12-01)

- What: all of M1 (`7d720e3..31c9f69`), reviewed in five parts because the
  range exceeds the review size limit; the four server-side parts are here:
  the job queue and worker, ingestion, data (fetch, sniffing, sources, db, ai,
  storage), edge (auth, env, headers, infrastructure). The UI part has its own
  file (`2026-12-01-m1-milestone-ui.md`). Focus: problems between tasks, which
  the per-task reviews couldn't see.
- Reviewer: Gemini 4 Neon (high), parallel runs, files of the range.
- Triage and fixes: one Claude (Opus 5.5) agent directly in `main`. Each
  finding was first reproduced by a failing test (races through
  `test/races.ts`, which runs another session's writes between two
  statements), or checked against the code, a measurement or an earlier
  review; fixes came test first.

## How the findings were handled

21 fixed, 2 rejected, 6 already handled.

| Part | # | Finding | Outcome |
| --- | --- | --- | --- |
| jobs | 1 | A requeue racing another requeue of the same job supersedes the job itself | Fixed (`d8cb055`): reproduced (the job ended `done`); the collision lookup excludes the job itself |
| jobs | 2 | An older job failing for good runs `onFailed` over a newer job with the same key | Fixed (`22c7ca4`) for ingestion: `markFailed` leaves a source alone while an ingest job for it is queued or running (reproduced). The notebook summary's `onFailed` already checked that (task 1.7, 2). An older job requeued after a newer one finished re-runs harmlessly: ingestion only works on pending sources, the summary's write checks its sources |
| jobs | 3 | Timeout and lost lease give the handler 0 ms to unwind: cleanup races `onFailed`, obeying handlers count as abandoned | Fixed (`93fac14`): reproduced for both; the handler gets up to 5 s (`ABORT_GRACE_MS`) before the outcome is written |
| jobs | 4 | The sweep races the gap between `fail()` and `onFailed` | Already handled: `reconcileIngestion` skips sources whose job ended within `GRACE_MS` (60 s; task 1.6, 2 and 5); its test "one that just ended, is left alone" covers it |
| jobs | 5 | A deduplicated request is dropped while the queued job waits out a backoff (up to 10 min, attempts nearly used) | Fixed (`daa4d6f`): reproduced; the request makes the queued job due no later than its own time, with fresh attempts, and wakes the workers |
| jobs | 6 | Raw error messages in `job.error`; a NUL byte breaks `fail()` | NUL fixed (`29107e4`): reproduced (Postgres 22021, the job stayed running and ran again); control characters go. Exposure rejected: nothing reads `job.error` for users (only `source.error`, which `failureMessage` makes generic for non-`JobError`s); the comment that said the UI shows it is corrected |
| jobs | 7 | `listen()` at startup outside the retry loop; invalid jobs fail silently | Invalid type or payload fixed (`93fac14`): reported and logged. Startup rejected: a database unreachable at startup ends `runWorker`, the worker exits 1 and Docker restarts it (`restart: unless-stopped`); the docstring said otherwise and now says so. A hung database at shutdown has no job to release; compose's grace period ends it |
| ingest | 1 | Link definitions collected last to first: a safe second definition hides an unsafe first | Fixed (`d0b4caf`): reproduced (`[x]: javascript:` survived); document order |
| ingest | 2 | After the passes the fallback escapes only `![`: deeply nested unsafe links and autolinks survive | Fixed (`d0b4caf`): reproduced with both inputs; the fallback escapes `\`, `[` and `<` |
| ingest | 3 | The notebook summary's cut drops a code span's closing fence and frees a URL as a link | Fixed (`9d17d39`): reproduced across cut positions; a cut summary is reduced to emphasis again, cut shorter while escapes make it too long |
| ingest | 4 | Overlap moves `chunk.page` to the previous page (M2 citations) | Fixed (`144f161`): reproduced; the page is where the chunk's own text starts (after the overlap). Stored chunks (test data only) keep the old page until re-ingested |
| ingest | 5 | Reconciliation fails a source retried meanwhile, re-pends a summary settled meanwhile | Fixed (`22c7ca4`): both reproduced; `markFailed` checks for a live job under the notebook's lock, `retrySource` now takes that lock, the summary trigger re-checks status and jobs under it |
| ingest | 6 | `pageMap` runs on every source: a marker in a page or note is eaten and makes page numbers | Fixed (`20ef097`): reproduced; only docling's output (`docler:docling`) is paged |
| ingest | 7 | Image transcription treats key, billing and model errors as an unreadable image | Fixed (`a31ad0d`): reproduced for 401, 403, 404 and Gemini's 400 "API key not valid"; uses the shared `modelFailure` |
| ingest | 8 | The job writes the title read at its start: a rename meanwhile is reverted; note edits lost | Rename fixed (`8e61c48`): reproduced for pasted text and uploads; the title is made from the current one under the row lock (a page's own title still replaces a URL's, as decided). Note edits rejected: M1 has no way to edit a source's Markdown (`setSourceNote` writes the separate `note` column) |
| ingest | 9 | `readPageLabels` ignores the signal and has no timeout | Fixed (`feebca6`): with a stalled labels promise the extraction hung (test timed out); now 30 s, then without labels, and a cancellation rejects at once. A pdf.js that keeps computing blocks the process, which no timer stops: the 5,000-page cap bounds that |
| ingest | 10 | An empty source summary is stored as ready | Fixed (`7dbfe3c`): reproduced; an invalid answer, retried like one that misses the schema (as the notebook summary does) |
| data | 1 | The queued-only dedupe index collides when a running job goes back to queued | Already handled: task 1.0, 3 moved it to task 1.1, whose `requeue()` supersedes on 23505 and whose reaper goes row by row; the one race left there is jobs 1 |
| data | 2 | `feed()` writes into a destroyed `meter`: unhandled `ERR_STREAM_DESTROYED` | Rejected: tried in Bun 1.4.5, a pipeline whose sink fails, then writes into the destroyed Transform, also with every `error` listener removed: no `error` event, no uncaught exception (`write()` returns false; Node's `errorOrDestroy`, which Bun ports, does nothing for a destroyed stream). The response is destroyed in `finally` |
| data | 3 | DOCX/PPTX with CP437 entry names refused as damaged | Fixed (`620ab8a`): reproduced (also two names differing only there); names compared by bytes, decoded as UTF-8 only with flag bit 11 |
| data | 4 | URLs with credentials stored, then refused by the fetch | Fixed (`b7f671c`): reproduced; refused when added, as the line's form error |
| data | 5 | Bidi and invisible characters survive in typed titles and the download's UTF-8 name | Fixed (`d319f6d`): reproduced; typed titles (rename, pasted text's title and first line) lose them like file names, `contentDisposition` drops them whatever the title, document titles also lose U+061C |
| data | 6 | `<html\n` or `<!DOCTYPE\nhtml>` sniffed as text | Fixed (`96d9382`): reproduced; any whitespace after the tag name counts (a deliberate step past the WHATWG rule) |
| data | 7 | The 500K paste cap and NUL stripping don't hold for URLs and Office files | Rejected: NUL is stripped from every extraction before it is stored (`src/lib/ingest/job.ts`, task 1.6, 3), titles and metadata through `cleanText`. The sizes are the spec's (10 MB per fetch, 20 MB per upload); 500K characters is a limit of the paste box, not of a source. Embedding cost is bounded by M6's budget reservation in `src/lib/ai` |
| data | 8 | Gemini's 768-dim embeddings not normalized, mocks are | Fixed (`a34020a`) as a guard: measured through `createAi`, `gemini-embedding-2` (the configured model) returns unit vectors at 768 (norm 1.000000), `gemini-embedding-001` about 0.586. Embeddings are now normalized, zero and non-finite ones refused. Stored rows need no re-embedding (local chunks have norms 0.99999997 to 1.0000004; production only has test data from the same model). M2 uses cosine distance |
| data | 9 | `sourcesPanel` omits the emoji the summary job sets | Already handled: the panel calls `router.refresh()` when the summary goes from pending to ready (`src/app/notebooks/[id]/sources/workspace.tsx`, `6422656`), which reloads the header with the emoji |
| edge | 1 | Requeuing a running deduped job violates the partial unique index | Already handled: as data 1 (tasks 1.0, 3 and 1.1, 3) |
| edge | 2 | `img-src` blocks GitHub avatars | Already handled: task 1.9, 5; checked again at `31c9f69`: nothing in `src/app` or `src/components` renders `user.image` |
| edge | 3 | Empty env strings break optional and defaulted schemas | Already handled: M0 review L4; `parseEnv` drops empty values before parsing |

## Gemini's reports

### Jobs (queue and worker)

#### 1. `src/lib/jobs/queue.ts:285-312` — `requeue()` can supersede the job itself and drop work completely
- **What is wrong**: After a unique-index violation on `job_dedupe_key_queued_idx`, `requeue()` self-joins `job` with `queued` on `dedupeKey` and `status = 'queued'` **without** excluding the job itself (`queued.id <> job.id`). If another caller finishes requeuing the same job in between the failed `UPDATE` and the `SELECT`, the join matches the job against itself, `(queued.createdAt, queued.id) > (job.createdAt, job.id)` evaluates to `false`, and lines 309–312 mark the job itself `status = 'done', error = SUPERSEDED`.
- **Concrete scenario**: Even in a single-worker deployment, `reapExpired()` runs on an interval concurrently with `runJob()`'s `fail()`/`release()`, and `held(lease)` (`queue.ts:110-116`) does not check `lockedUntil > now()` (only `reapExpired` checks `lockedUntil < now()`).
  1. `J_old` is `queued` and a newer `J_new` (same `dedupeKey`) is `running` with an expired lease.
  2. `fail(J_new)` (or `release(J_new)`) and `reapExpired()` both call `requeue(J_new.id, ...)` and both hit `23505` against `J_old`.
  3. `reapExpired()` supersedes `J_old` and moves `J_new` to `status = 'queued'`.
  4. `fail()`/`release()` runs the `SELECT`, joins `J_new` with itself (`other.id === J_new.id`, `other.newer === false`), and executes `UPDATE job SET status = 'done', error = SUPERSEDED WHERE id = J_new.id AND status = 'queued'`.
  5. Both `J_old` and `J_new` are now `done` (`SUPERSEDED`) and no job remains—leaving the source stuck in `processing` (until reconciliation marks it failed) or the notebook summary permanently stale. (The same race also occurs between two workers running `reapExpired()` concurrently.)
- **Confidence**: High.

---

#### 2. `src/lib/jobs/queue.ts:169-176`, `src/lib/jobs/queue.ts:227-245`, `src/lib/jobs/registry.ts:30` — Older job failing permanently triggers `onFailed` and clobbers a newer job with the same `dedupeKey`
- **What is wrong**: `enqueue()` explicitly permits queuing a newer job `J2` with the same `dedupeKey` while an older job `J1` is `running`, and `claim()` allows `J2` to run concurrently (or after `J1` stalls). Unlike `requeue()`, neither `fail()` (when `!retryable` or `attempts >= maxAttempts`) nor `reapExpired()` (when `attempts >= maxAttempts`) checks whether a newer job with the same `dedupeKey` is already `queued`, `running`, or `done`. Both unconditionally fail `J1` and invoke `onFailed`. Moreover, `onFailed(payload, failure)` (`registry.ts:30`) does not receive `job` (`id`, `createdAt`, `dedupeKey`), so handlers cannot tell that their job is obsolete. (Similarly, `requeue()` only detects `status = 'queued'` conflicts, so an older `J1` that fails transiently after a newer `J2` already completed will still be requeued and re-run over `J2`'s newer output.)
- **Concrete scenario**: `J1` (`notebook-summary:<id>` or `ingest:<id>`) is running on its last attempt (or hits a non-retryable error). A newer `J2` with the same `dedupeKey` is enqueued and either waiting in `queued`, actively `running`, or already `done`. `J1` fails or its lease expires -> `worker.ts` calls `onFailed(payload, failure)` -> the handler marks the source/summary as failed, overwriting `J2`'s in-flight or already-completed state.
- **What to check**: Check `ingestJob.onFailed` and `notebookSummaryJob.onFailed`—even if they guard updates with `WHERE status = 'processing'`, that still matches while `J2` is `queued` or `running`.
- **Confidence**: High.

---

#### 3. `src/lib/jobs/worker.ts:264-297`, `src/lib/jobs/worker.ts:315-325` — Zero abort grace period on `timeout` and `lease` loss causes handler/`onFailed` races and false-positive abandonment
- **What is wrong**: `afterShutdown` gives a handler `SHUTDOWN_GRACE_MS` (20 s) to obey `signal`, but `whenAborted(timeout, ...)` and `whenAborted(lease.signal, ...)` resolve `Promise.race` on the exact same tick `signal` aborts—giving the handler 0 ms to unwind before `runJob` writes the outcome, runs `onFailed`, checks `if (running)`, and returns to claim the next job.
  - On **lease loss**, `if (lease.signal.aborted) return "lost";` (`worker.ts:279`) executes with zero `await`s before `finally`. Because `handler`'s `.then(...).finally(() => { running = false; })` settles on a later microtask than `Promise.race` resuming, `running` is **always** `true` in `finally`, even for a trivial obeying handler like `noopJob`.
  - On **timeout**, the handler only gets the latency of a single DB `UPDATE` (~1–5 ms) to kill child processes, abort network streams, or roll back/clean up before `failedForGood` (`onFailed`) runs and `running` is checked.
- **Concrete scenario**:
  1. `ingestJob` hits `timeoutMs` on its last attempt while finishing a write or terminating a PDF-conversion subprocess. `whenAborted(timeout)` resolves immediately; `fail()` and `onFailed()` mark the source `failed` while the handler is still unwinding, racing with the handler's final DB/storage writes (e.g., setting the source `ready` after `onFailed` set it `failed`, or leaving orphan chunks/files).
  2. Each timeout or lease loss with > a few ms of async cleanup adds the handler to `abandoned`; after 3 such events (`abandoned.size > MAX_ABANDONED`, `worker.ts:167`), the worker throws and crashes even though the handlers properly respected `signal`.
- **Confidence**: High.

---

#### 4. `src/lib/jobs/worker.ts:120-143`, `src/lib/jobs/worker.ts:300-313`, `src/worker/index.ts:77-82` — Uncoordinated `sweep()` (`reconcileIngestion`) races with `runJob()` and `reap()` between `fail()` and `onFailed()`
- **What is wrong**: Startup carefully sequences `await reap(); await sweep();` (`worker.ts:141-143`, noting `// After the reap: jobs it failed for good have had their onFailed.`), but the recurring timers (`reaper` at 30 s, `sweeper` at 60 s) are independent `setInterval`s that collide every 60 s and run completely concurrently with `runJob()`. In both `runJob()` (`worker.ts:300-313`) and `reapExpired()` (`queue.ts:229-243`), the job row is updated to `status = 'failed'` in one statement and `onFailed` runs afterward in a separate step.
- **Concrete scenario**: A PDF ingestion runs for 2 minutes (`source.status = 'processing'`, `updatedAt` 2 minutes old) and throws a non-retryable `JobError("PDF is password-protected")`. `fail()` commits `job.status = 'failed'`. Before `failedForGood()` updates the source row (or during the same gap in `reapExpired()` when the 30 s and 60 s intervals fire together), `sweep()` runs `reconcileIngestion()`, sees a 2-minute-old `processing` source with no `queued`/`running` job, and marks it failed with a generic reconciliation error—racing with `onFailed` and losing the user-facing `JobError` message.
- **What to check**: Whether `reconcileIngestion()` checks the timestamp of the most recent `failed` job (with a grace window) rather than only checking `source.updatedAt` and the absence of `queued`/`running` jobs.
- **Confidence**: Medium.

---

#### 5. `src/lib/jobs/queue.ts:51-75` — `enqueue()` silently drops new deduped work while a prior attempt is sitting in exponential backoff
- **What is wrong**: When a job with the same `dedupeKey` is already `queued`, `enqueue()` does `onConflictDoNothing` and returns `null` without sending `pg_notify` or resetting `runAfter` / `attempts`. A job that failed transiently and was requeued with exponential backoff (up to `BACKOFF_MAX_MS` = 10 minutes) still has `status = 'queued'`.
- **Concrete scenario**: `notebookSummaryJob` (deduped by notebook) fails transiently 4 times and is requeued with `status = 'queued'`, `attempts = 4` (e.g., 1 attempt left), and `runAfter = now() + 80s` (or up to 10 min). A new source finishes ingesting and calls `enqueue("notebook-summary", ..., { dedupeKey })`. `enqueue()` silently drops it: the user waits out the old backoff before the summary updates, and the new request inherits the nearly exhausted `attempts` counter (and if any caller passes updated fields in `payload` under the same `dedupeKey`, they are discarded).
- **What to check**: Check all callers' `dedupeKey` formats (confirm they are prefixed by job type so two job types cannot collide on a bare `sourceId`/`notebookId`, and whether any deduped job expects immediate re-run or carries changing payload fields).
- **Confidence**: High.

---

#### 6. `src/lib/jobs/worker.ts:304-309`, `src/lib/jobs/queue.ts:23-24`, `src/lib/jobs/queue.ts:148-155` — Raw non-`JobError` messages are persisted to UI-facing `job.error`, and NUL bytes break `fail()`
- **What is wrong**: Comments in `queue.ts:23,149` state that `job.error` is displayed in the UI, and `registry.ts:37-40` distinguishes user-facing `JobError` messages from unexpected errors. However, `worker.ts:307-308` writes raw `error.message` (up to 2000 chars) for **any** unexpected exception directly into `job.error`, without stripping internal details or NUL (`\0`) bytes.
- **Concrete scenario**:
  1. An unexpected DB error, internal service fetch error (e.g., internal container hostname/port/URL), or filesystem error occurs; raw SQL, paths, or internal endpoints are stored in `job.error` and exposed if any API/UI surfaces that column.
  2. If an upstream parser/subprocess error includes a `\0` byte from untrusted input, PostgreSQL rejects `fail()`'s `UPDATE` with `22021` (`invalid byte sequence for encoding "UTF8": 0x00`), throwing out of `runJob` into `runWorker`'s DB-error catch block; the job stays `running` until lease expiry, gets reaped, and repeats until `maxAttempts` is exhausted with `LEASE_EXPIRED`.
- **What to check**: Check whether any API route or UI component reads and displays `job.error` directly (as opposed to only `source.error` written by `onFailed`).
- **Confidence**: Medium.

---

#### 7. `src/lib/jobs/worker.ts:83-87`, `src/lib/jobs/worker.ts:141-143`, `src/lib/jobs/worker.ts:203-212` — Unhandled startup DB error / shutdown ignore and silent invalid-job failures
- **What is wrong**:
  1. `listen()` (`worker.ts:83`) is called outside the retry loop (despite the docstring on lines 72–74 claiming brief DB outages don't end the worker), and neither `listen()`, startup `reap()`, nor startup `sweep()` observes `options.signal`.
  2. In `runJob()` (`worker.ts:203-212`), `Unknown job type` and `Invalid payload` call `fail()` directly without invoking `options.onError` or `log` (and without `onFailed`), failing silently with no Sentry alert or log line.
- **Concrete scenario**:
  1. Postgres is briefly restarting when the worker boots or shuts down: `listen()` rejects and crashes the worker immediately (or hangs past `SIGTERM` until `SIGKILL` if unreachable).
  2. A schema/type mismatch between web `enqueue()` and the worker registry fails every job silently in the DB with no log or Sentry event, leaving sources stuck until `reconcileIngestion` marks them failed with a generic error.
- **What to check**: Check whether `listen()` in `@/lib/db` retries initial connection failures internally, and whether the compose `worker` entrypoint passes `--conditions=react-server` (since `queue.ts`, `registry.ts`, and `worker.ts` all `import "server-only"`).
- **Confidence**: Medium.

### Ingestion

#### 1. `src/lib/ingest/extract/markdown.ts:56-68` — Link-reference sanitizer evaluates definitions in reverse order, bypassing URL protocol filtering
- **What is wrong:** `definitions(root)` traverses the mdast tree using `stack.push(...children)` + `stack.pop()` (LIFO), visiting nodes in reverse document order. Because it stores only the first definition it encounters (`!urls.has(node.identifier)`), the **last** definition wins here—the exact opposite of CommonMark §4.7 (and of the comment on line 61).
- **Scenario:** An untrusted source (uploaded `.md`/`.txt`, fetched URL, PDF, or Gemini transcription) contains:
  ```markdown
  [click][x]

  [x]: javascript:alert(1)
  [x]: https://example.com
  ```
  `definitions(root)` visits `[x]: https://example.com` first, maps `"x"` to `"https://example.com"`, and ignores `[x]: javascript:alert(1)`. `sanitizeOnce` sees an allowed URL and leaves `[click][x]` and both definitions intact in `source.markdown` and chunks. Any CommonMark-compliant renderer or exporter resolves `[click][x]` to the first definition: `javascript:alert(1)`.
- **Confidence:** high

---

#### 2. `src/lib/ingest/extract/markdown.ts:128-138` — `sanitizeMarkdown` fallback after `MAX_PASSES` leaves disallowed links and autolinks intact
- **What is wrong:** After 3 passes of `sanitizeOnce`, line 137 checks `sanitizeOnce(text) === text ? text : text.replaceAll("![", "!\\[")`. When `sanitizeOnce(text)` still found disallowed syntax, it discards that 4th pass's sanitized output and returns the unsanitized `text` with only `![` escaped. Non-image links and autolinks are completely unaffected by `.replaceAll("![", "!\\[")`.
- **Scenario:**
  - Input `[[[[click](javascript:1)](javascript:2)](javascript:3)](javascript:4)` unwraps one layer per pass; after pass 3 `text` is `[click](javascript:4)`. Line 137 sees `sanitizeOnce(text) !== text`, drops the result, and returns `"[click](javascript:4)"` unchanged.
  - Input `<[[[](javascript:1)](javascript:2)](javascript:3)javascript:alert(1)>` becomes `<javascript:alert(1)>` after pass 3, and line 137 returns the live `<javascript:alert(1)>` autolink unchanged.
- **Confidence:** high

---

#### 3. `src/lib/ingest/notebook-summary.ts:175-179` — Post-sanitization truncation can strip a `codeSpan`'s closing backticks and re-enable clickable exfiltration links
- **What is wrong:** `inlineEmphasisOnly` (`src/lib/ingest/extract/markdown.ts:212-246`) neutralizes bare GFM autolink literals in model-generated notebook summaries by wrapping them in backtick code spans (`codeSpan`). `cleanSummaryMarkdown` runs `cleanText(..., MAX_SUMMARY)` *after* `inlineEmphasisOnly`. If a wrapped URL straddles the 2,000-code-point limit, `cleanText` slices off the closing backtick fence and appends `…`, turning the opening fence into literal text and re-exposing the URL as a GFM autolink literal.
- **Scenario:** A prompt-injected source induces the model to output ~1,960 characters of prose followed by `` https://evil.example/?d=exfiltrated_secret_value` ``. `inlineEmphasisOnly` wraps it via `codeSpan` (adding a leading space because the URL ends with `` ` ``) as `` `` https://evil.example/?d=exfiltrated_secret_value` `` ``. `cleanText(..., 2000)` truncates the closing `` `` ``, leaving `... `` https://evil.example/?d=exfiltrated_…`. Because the opening backticks are unmatched and followed by whitespace, GFM renders `https://evil.example/?d=exfiltrated_…` as a clickable link (and in `micromark-extension-gfm-autolink-literal`, `https://` autolinks also match directly after `` ` `` without a trailing backtick or space).
- **Confidence:** high

---

#### 4. `src/lib/ingest/chunk.ts:225-256` — Overlap shifts `chunk.page` (and `chunk.pageLabel`) back by one page on continuous multi-page PDFs, breaking M2 citations
- **What is wrong:** When prose overlaps from the previous chunk, `start` is rewound to `from` (`overlapStart(...)`), and `emit()` computes `page: pageAt(pages, start)` at that overlap offset rather than at the start of the chunk's own non-overlap content (`next.start`). `src/lib/ingest/job.ts:291-305` then persists only `chunk.page` and `chunk.pageLabel` and discards the `pages` offset map, so M2 cannot recover the true page from `startOffset`/`endOffset`.
- **Scenario:** A multi-page PDF with continuous prose (no heading at page breaks) has Page 1 at `0..2800`, Page 2 at `2802..5600`, Page 3 at `5602..8400`:
  - Chunk 0 covers `[0, 2800)` -> `page = 1`.
  - Chunk 1 covers Page 2 plus ~400 chars of overlap from Page 1 (`[2400, 5600)`) -> `pageAt(pages, 2400)` records `page = 1` (and Page 1's `pageLabel`), even though ~88% of the chunk is Page 2.
  - Chunk 2 covers Page 3 plus overlap from Page 2 (`[5200, 8400)`) -> records `page = 2`.
  Every page without a heading at its top gets misattributed to the preceding page in M2 citations.
- **Confidence:** high

---

#### 5. `src/lib/ingest/reconcile.ts:45-79` — Missing lock-time re-checks allow reconciliation to fail freshly retried sources and clobber settled notebook summary statuses
- **What is wrong:** `reconcileIngestion()` selects `stranded` sources and `waiting` notebooks outside any lock, then mutates each inside a transaction (`markFailed` / `summarizeWhenSettled`) without re-checking inside that transaction that no live job exists (for sources/notebooks) or that `notebook.summaryStatus` is still `"pending"` (for notebooks). Unlike `notebookSummaryJob.onFailed`, `markFailed` (`src/lib/ingest/job.ts:183-198`) also does not check for another queued/running `INGEST` job.
- **Scenario:**
  - **Sources:** Worker A's `stranded` query finds source S1 (`processing`, old failed job > 60s ago). Before Worker A calls `markFailed`, Worker B's reconcile (or a delayed `onFailed`) marks S1 `failed`, and the user retries S1 (`status = "queued"`, new `INGEST` job J2 enqueued). Worker A's `markFailed(S1, MESSAGES.unexpected)` matches `status IN ('queued', 'processing')`, flips S1 back to `failed`, and causes J2 to no-op. *(Also check outside this diff: if any upload/create route inserts a `queued` source before committing `enqueueIngest`, reconcile can mark an in-flight upload failed the same way.)*
  - **Notebooks:** Worker A's `waiting` query finds notebook N1 (`summaryStatus = "pending"`, no live job). Before Worker A locks N1, a delayed `onFailed` sets `summaryStatus = "failed"` (or a concurrent reconcile's job finishes and sets `"ready"`). Worker A then locks N1 and calls `summarizeWhenSettled(tx, N1)` unconditionally, overwriting `"failed"`/`"ready"` back to `"pending"` and enqueueing an extra summary job.
- **Confidence:** high

---

#### 6. `src/lib/ingest/job.ts:229` — `pageMap()` runs unconditionally on non-PDF sources, stripping text and allowing spoofed page numbers in citations
- **What is wrong:** `src/lib/ingest/extract/index.ts:117` only parses docler page counts when `converter === "docling"` (PDFs), leaving `source.pageCount = null` for HTML, pasted text, notes, DOCX/PPTX, and images. However, `job.ts:229` runs `pageMap()` unconditionally on `extraction.markdown` for all sources instead of restricting it to `extraction.meta.extraction === "docler:docling"`.
- **Scenario:** An untrusted web page, Markdown upload, DOCX, or user note contains `<!-- docler:page_break {"next_page":42} -->`. `pageMap()` strips that text from `source.markdown` and assigns `chunk.page = 42` to subsequent chunks while `source.pageCount` remains `null`. M2 citations over a web page or note then display bogus page numbers (`p. 42`), and user notes containing that string silently lose it.
- **Confidence:** high

---

#### 7. `src/lib/ingest/extract/image.ts:62-80` — Provider auth/billing/model-ID errors are treated as permanent "unreadable image" failures instead of retryable outages
- **What is wrong:** `src/lib/ingest/model-failure.ts:19-48` explicitly distinguishes input rejections (`400`/`413`/`422` without an API-key error) from provider/config errors (`401`/`402`/`403`/`404` and Gemini's HTTP `400` invalid-API-key response), returning `retryable: true, report: true` with `UNAVAILABLE`. `extract/image.ts` rolls its own `failure()` helper that maps every `4xx` except `408`/`429` to a non-retryable `ExtractionError("This image couldn't be read.")` without `report: true`.
- **Scenario:** `GEMINI_API_KEY` is expired/invalid (Gemini returns HTTP 400 `"API key not valid"`), billing/permissions return 403, or the `"fast"` model ID returns 404. PDF/text ingestion and notebook summaries retry and report an AI service outage, whereas every image source fails immediately and permanently with `"This image couldn't be read."` and no error reporting.
- **Confidence:** high

---

#### 8. `src/lib/ingest/job.ts:218-222, 283-290, 307-335` — Stale `row` snapshot at job start can revert renames or clobber concurrent note edits
- **What is wrong:** `ingestJob` reads `row.title` and `row.markdown` once at the start of `run()` (up to 15 minutes before commit). Inside the commit transaction, it only checks `PENDING.includes(locked.status)` (`"queued"` or `"processing"`), then unconditionally overwrites `source.title` and `source.markdown` with values derived from the initial snapshot and sets `status = "ready"`.
- **Scenario:**
  - If a user edits a `note` source while an ingestion run J1 is `processing` (updating `source.markdown` to V2, setting `status = "queued"`, and enqueueing J2), J1 commits when `locked.status === "queued"`, overwrites `source.markdown` back to V1, writes V1 chunks, and sets `status = "ready"`; J2 then sees `status = "ready"` and exits without running, permanently losing V2.
  - Similarly, if a user renames a source while `processing`, committing `title` reverts the rename.
  - *What to check outside this diff:* Whether the source rename and note edit endpoints allow editing while `status IN ('queued', 'processing')`, and whether note editing clears `contentHash` (otherwise `duplicateOf` at `job.ts:154-166` will also match the stale `contentHash` while re-ingesting).
- **Confidence:** medium

---

#### 9. `src/lib/ingest/extract/index.ts:104-110` — `readPageLabels` ignores `AbortSignal` and has no timeout
- **What is wrong:** `convertBytes` starts `readPageLabels(bytes)` alongside `docler.convert()`, then unconditionally `await labels` after docler finishes, passing neither `options.signal` nor a timeout into `src/lib/ingest/page-labels.ts`.
- **Scenario:** On a malformed/adversarial PDF where `docler.convert()` finishes (or fails quickly) while `pdf.js` (`getDocumentProxy` / `getPageLabels`) stalls, `await labels` blocks completion and ignores job cancellation/lease-expiry (`options.signal`), stalling the job over optional metadata; if `docler.convert()` throws, `readPageLabels` keeps running in the background holding a copied `Uint8Array` (`pdf.slice()`) with no way to destroy the `loadingTask` early.
- **Confidence:** medium

---

#### 10. `src/lib/ingest/summarize.ts:120-143` — Empty source summary is stored as `ready` without retry (unlike `notebook-summary.ts`)
- **What is wrong:** `notebook-summary.ts:280-282` rejects an empty cleaned summary as a retryable `JobError`, whereas `summarize.ts` returns `summary: cleanText(raw.summary, MAX_SUMMARY) ?? ""` without validating non-emptiness, and `job.ts:332` writes `summary: ""` and marks the source `ready`.
- **Scenario:** A flaky fast-model response or prompt-injected source returns `{ summary: "", topics: [], questions: [] }` (or whitespace/control chars only). Ingestion succeeds without retrying, permanently storing an empty source summary that later feeds `Summary: (none)` into `notebook-summary.ts:122`.
- **Confidence:** high

### Data (fetch, sniff, sources, db, ai, storage)

#### 1. `src/lib/db/schema.ts:320-324` — Partial unique index `job_dedupe_key_queued_idx` can deadlock retries and lease recovery

**What is wrong:** `job_dedupe_key_queued_idx` enforces uniqueness on `dedupe_key` over `WHERE status = 'queued'` specifically so a new job with the same `dedupeKey` can be queued while an older one is `running`. However, if the `running` job later needs to transition back to `queued` (transient retry with backoff or expired-lease reclaim), Postgres rejects the `UPDATE` with `23505` (`unique_violation`) because the newer `queued` row already holds that `dedupeKey`.

**Scenario:**
1. Job `J1` (`dedupeKey = "notebook-summary:<id>"`) is claimed (`status = 'running'`).
2. While `J1` runs, another source settles or is removed (`removeSource` -> `summarizeWhenSettled`), inserting `J2` with the same `dedupeKey` and `status = 'queued'`.
3. `J1` either hits a retryable failure or its worker crashes and `locked_until` expires.
4. Moving `J1` back to `status = 'queued'` fails with `23505` on `job_dedupe_key_queued_idx`. If lease recovery runs a bulk `UPDATE job SET status = 'queued' WHERE status = 'running' AND locked_until < now()`, that single collision aborts reclaiming *all* expired running jobs until `J2` is claimed; if single-job retry doesn't handle `23505`, `J1` stays stuck in `'running'`.

**What to check:** Inspect `src/lib/jobs/` (not in this diff) to verify both retry-requeue and lease-reclaim handle a duplicate queued `dedupeKey` (e.g., completing/deleting the superseded `running` job instead of transitioning it back to `queued`).

**Confidence:** medium *(depends on `src/lib/jobs/` handling)*

---

#### 2. `src/lib/fetch/guarded.ts:317-334` (with `397-419`) — `feed()` can write into a destroyed `meter` stream and emit an unhandled `'error'`

**What is wrong:** `feed(response, meter)` manually forwards `response` `'data'` and `'end'` events into `meter` without checking `into.destroyed` or stopping/destroying `response` when `meter` closes. Meanwhile, `response.destroy()` only runs in `readBody`'s `finally` block *after* `await pipeline(...)` settles.

**Scenario:**
1. A URL returns a compressed (`gzip`/`br`/`deflate`) response that fails in `sink` (e.g., `FetchRefused("unsupported-type")` after 1,445 decoded bytes, or `FetchRefused("too-large")` on a compression bomb) or times out via `signal`.
2. `pipeline(meter, decoder, sink, { signal })` destroys `meter` (with no error, since `sink` errored) and `decoder` (a native zlib stream whose teardown completes asynchronously). `meter` closes first and `pipeline` removes its error listener while `await done` still waits for `decoder` to close.
3. Because `response` is neither paused nor destroyed yet, another arriving TCP chunk fires `response`'s `'data'` handler and calls `into.write(chunk)` on the destroyed, listener-less `meter`, emitting an unhandled `ERR_STREAM_DESTROYED` error that can crash the worker process (stranding in-flight jobs until lease expiry).

*(Guarding `if (into.destroyed) return;` in `feed()` and calling `response.destroy()` on `into.once("close", ...)` prevents this.)*

**Confidence:** medium *(exact listener-teardown timing depends on Bun 1.4.5's `node:stream` / `node:zlib` internals, though writing into a destroyed `Writable` without stopping `response` is a real stream-lifecycle bug)*

---

#### 3. `src/lib/sniff.ts:346, 389, 421-432` — Valid DOCX/PPTX files with non-UTF-8 (CP437) ZIP entry names are rejected as `zip-corrupt`

**What is wrong:** `readDirectory` decodes ZIP entry names using `new TextDecoder("utf-8")` (noting in a comment that non-UTF-8 entries use CP437), and `readLocalHeaders` then re-encodes `entry.name` with `new TextEncoder()` to compare byte-for-byte against the local header's raw filename bytes. Any non-ASCII CP437/Windows-1252 byte (invalid UTF-8) is lossily turned into U+FFFD (`\uFFFD`) on decode and re-encoded as 3 bytes (`EF BF BD`), which never matches the original byte.

**Scenario:**
- Input: A valid `.docx` or `.pptx` (e.g., from Windows/German Office tooling without UTF-8 flag bit 11) containing an embedded image or attachment such as `word/media/Übersicht.png` (CP437 byte `0x9A` or Latin-1 `0xDC`).
- Outcome: `readDirectory` decodes it as `word/media/\uFFFDbersicht.png`; `readLocalHeaders` encodes that as `... EF BF BD ...`, fails the length/byte check against `localName`, and rejects the upload or fetched URL with `zip-corrupt` ("This file is damaged."). Similarly, two distinct non-UTF-8 entry names differing only in non-ASCII characters (e.g., `ä.png` vs `ö.png`) collapse to the same string and falsely fail the duplicate-name check on line 394.

**Confidence:** high

---

#### 4. `src/lib/sources/queries.ts:163-170, 294-303` vs `src/lib/fetch/guarded.ts:141-146` — `addUrlSources` stores URLs with credentials that `guardedFetch` always refuses

**What is wrong:** `guardedFetch` explicitly refuses URLs with `username` or `password` (`credentials-in-url`) so credentials are never stored/shown and `trusted.org@evil` spoofing links are rejected. However, `httpUrl` in `src/lib/sources/queries.ts` uses `z.url({ protocol: /^https?$/ })`, which accepts userinfo.

**Scenario:**
- Input: User submits `https://alice:s3cret@example.com/doc.pdf` (or `https://trusted.org@evil.example/page`) via `addUrlSources`.
- Outcome: Validation succeeds, the raw URL including plaintext credentials is persisted in `source.originalUrl` (and returned by `getSource`), a slot in `MAX_SOURCES_PER_NOTEBOOK` is consumed, and ingestion is guaranteed to fail asynchronously with `credentials-in-url` instead of returning a per-line form error via `urlIssues`.

**Confidence:** high

---

#### 5. `src/lib/sources/files.ts:101-114, 141-147, 485` vs `src/lib/sources/queries.ts:175-180` — Bidi/invisible-character sanitization in `titleFromFilename` is bypassed by `sourceTitle` and `contentDisposition`

**What is wrong:** `titleFromFilename` carefully strips Unicode Bidi override characters (`U+061C`, `U+200E/F`, `U+202A–U+202E`, `U+2066–U+2069`) and zero-width characters so downloaded files cannot visually spoof extensions (`invoicefdp.exe`). However:
1. `fileResponse` builds `Content-Disposition` from `row.title`, and `contentDisposition()` only strips control/unsafe characters and path separators (`/`, `\`, `:`) from the legacy ASCII `filename="..."` fallback—not from `filename*=UTF-8''...`, which modern browsers actually use.
2. `sourceTitle` (`queries.ts:175-180`), `textInput.title` (`199-203`), and `firstLineTitle` (`222-238`) only reject `\p{Cc}` (control characters), not `\p{Cf}` / Bidi / zero-width characters.

**Scenario:**
- If ingestion's `titleFor` (not in this diff) applies the same `\P{Cc}` validation when replacing `source.title` from untrusted PDF/Office metadata, a crafted PDF can inject `\u202E` into `source.title`, which `fileResponse` serves verbatim in `filename*=UTF-8''...`—bypassing `titleFromFilename`.
- Independently, `renameSource` accepts `"\u200B"` (passes `.trim().min(1)` and `/^\P{Cc}*$/u`), producing a visually empty source title in the UI and a `"\u200B.pdf"` download name, and accepts `"\u202Efdp.exe"` for Bidi-spoofed downloads.

**What to check:** Also verify ingestion's `titleFor` strips `INVISIBLE` (not just `\p{Cc}`) before storing untrusted titles.

**Confidence:** high

---

#### 6. `src/lib/sniff.ts:81-94` — `looksLikeHtml` misclassifies valid HTML with a newline or tab after the opening tag as plain `"text"`

**What is wrong:** Unlike the XHTML branch on line 87 (`/<(!doctype html|html)[\s>]/`), the main HTML branch on line 92 only accepts `0x20` (space) or `0x3e` (`>`) immediately after the tag name (`next === 0x20 || next === 0x3e`), rejecting `\n`, `\r`, and `\t`.

**Scenario:**
- Input: A web page beginning with `<html\nlang="en">` or `<!DOCTYPE\nhtml>` (common in multiline templates).
- Outcome: `looksLikeHtml` returns `false`, `looksLikeText` returns `true`, and `guardedFetch` classifies the response as `type: "text"` instead of `"html"`. Ingestion then bypasses Readability and stores/chunks raw HTML tags, `<script>`, and `<style>` blocks as plain text, degrading search and M2 citations.

**Confidence:** high

---

#### 7. `src/lib/sources/queries.ts:195, 210` vs `src/lib/fetch/guarded.ts:31` & `src/lib/sniff.ts:38-39, 96-107` — Pasted-text size cap (500K chars) and NUL-byte sanitization aren't enforced on URL/Office paths

**What is wrong:**
1. **Size/chunk limit mismatch:** `addTextSource` caps pasted text at `500_000` characters, whereas `guardedFetch` accepts up to `10 MB` (`MAX_TEXT_BYTES`) of `type: "text"` or `"html"` (~20× larger) and `sniff.ts` allows Office archives unpacking up to `200 MB` (`100 MB` single entry).
2. **NUL bytes after byte 1,445:** `addTextSource` strips `\0` because Postgres rejects NUL in `text` columns, whereas `sniffHead` only checks the first `SNIFF_BYTES` (1,445 bytes) in `looksLikeText`.

**Scenario:**
- Hosting a 10 MB `.txt` file at a public URL (or uploading a dense DOCX) bypasses the 500K-character text limit if ingestion doesn't cap extracted Markdown length or chunk count—producing 10,000+ chunks, hundreds of embedding calls, and slowing M2's exact (non-HNSW) vector scan over the notebook's chunks.
- A URL returning plain text with a `\0` byte after offset 1,445 passes `guardedFetch` as `type: "text"`; if ingestion writes it without stripping `\0`, Postgres rejects the insert with `invalid byte sequence for encoding "UTF8": 0x00`.

**What to check:** Verify the ingestion/chunking pipeline (outside this diff) enforces a per-source extracted-text or chunk-count cap across all source kinds and strips `\0` before writing `source.markdown` and `chunk.text`.

**Confidence:** medium *(depends on ingestion pipeline guards not included in this diff)*

---

#### 8. `src/lib/ai/index.ts:54-63, 71-103` vs `src/lib/ai/mock.ts:155-166` — Truncated 768-dim Gemini embeddings are not L2-normalized (while mocks are), creating an M2 retrieval trap

**What is wrong:** `embedDocuments` and `embedQuery` request `outputDimensionality: 768` (`EMBEDDING_DIMENSIONS`), and `checkDimensions` only checks array length—it neither L2-normalizes nor rejects zero/non-finite vectors. With `gemini-embedding-001` (natively 3,072 dimensions), Google's API returns unnormalized vectors when truncated below 3,072, whereas `mockEmbedding` always returns unit-normalized, non-zero vectors.

**Scenario:**
- When M2 implements vector search over `chunk.embedding`, if it uses pgvector inner product (`<#>`) or L2 distance (`<->`) instead of cosine distance (`<=>`), every test under `AI_MOCK=1` will pass with identical rankings (because mock embeddings have norm 1), while production searches against truncated Gemini embeddings will silently produce wrong rankings biased by vector norm. Even with `<=>`, a zero vector yields `NaN` distance in pgvector.

**What to check:** Check `MODEL_EMBEDDING` in `src/lib/env.ts`; if it uses `gemini-embedding-001` (or any MRL-truncated model), either L2-normalize (and guard non-finite/zero vectors) in `src/lib/ai/index.ts` or ensure M2 strictly uses `<=>` (cosine distance).

**Confidence:** medium *(depends on `MODEL_EMBEDDING` and M2's chosen pgvector operator)*

---

#### 9. `src/lib/sources/queries.ts:115-149` vs `src/lib/db/schema.ts:157-172` — `sourcesPanel` omits `notebook.emoji` updated by the notebook-summary job

**What is wrong:** `schema.ts` notes that the notebook-summary job replaces `DEFAULT_NOTEBOOK_EMOJI` (`"📓"`) with a suggested emoji, and `sourcesPanel` is the polling payload for the sources panel and chat column while sources and the notebook summary settle. However, `sourcesPanel` only selects `{ summary, summaryStatus, suggestedQuestions }` from `notebook`, omitting `emoji`.

**Scenario:**
- User creates a notebook (starts with `📓`), adds their first source, and polls `sourcesPanel` until `summaryStatus` transitions to `"ready"`. The summary and suggested questions update and polling stops, while the notebook keeps displaying `📓` until a full page reload (unless the client triggers `router.refresh()` on transition to `"ready"`).

**What to check:** Check whether the client polling hook triggers `router.refresh()` when `summaryStatus` becomes `"ready"`; if not, include `emoji` in `sourcesPanel`.

**Confidence:** medium *(depends on UI polling code not in this diff)*

### Edge (auth, env, headers, infrastructure)

#### 1. `drizzle/0003_shallow_queen_noir.sql:74` (and `compose.yml:118`) — Requeuing a `running` deduped job can violate `job_dedupe_key_queued_idx`

- **What is wrong:** `job_dedupe_key_queued_idx` is a partial unique index on `("dedupe_key") WHERE status = 'queued'`. That deliberately allows a second job with the same `dedupe_key` (such as a coalesced `notebook-summary` job) to be inserted in `'queued'` while the first job is `'running'`. However, if the `'running'` job later needs to return to `'queued'`—on retryable failure, on graceful `SIGTERM` release (`compose.yml:118`), or during stale-lease reclamation after a worker crash—updating its status back to `'queued'` hits PostgreSQL `23505` (`unique_violation`) against the already-queued sibling.
- **Concrete scenario:**
  1. Source 1 finishes; Job A (`dedupe_key = 'notebook-summary:<id>'`) is claimed (`status = 'running'`).
  2. While Job A is running, Source 2 finishes and enqueues Job B with the same `dedupe_key` (`status = 'queued'`).
  3. Job A hits a transient Gemini error (attempt 1 of 3), or the worker receives `SIGTERM` during deploy and releases Job A, or the worker crashes and a new worker reclaims expired locks via `UPDATE job SET status = 'queued' ...`.
  4. The `UPDATE` fails with `23505` on `job_dedupe_key_queued_idx`. For a single-job retry/release, Job A is left stuck in `'running'` (and may abort the shutdown/error handler). For a bulk stale-lock reclaim (`WHERE status = 'running' AND locked_until < now()`), the entire transaction rolls back on every poll tick, wedging Job A and blocking reclamation of all other crashed jobs while Job B remains `'queued'`.
- **What to check:** `src/lib/jobs/queue.ts` (not in this diff) — verify whether retry, `SIGTERM` release, and stale-lock reclaim detect an already-queued sibling with the same `dedupe_key` (marking the superseded `running` job `done` or deleting it instead of transitioning it to `'queued'`).
- **Confidence:** high (schema-level conflict is certain; impact depends on whether `src/lib/jobs/queue.ts` explicitly handles it).

---

#### 2. `src/lib/security-headers.ts:39` — `img-src 'self' data: blob:` blocks GitHub OAuth avatars if rendered

- **What is wrong:** The app's CSP restricts images to `'self' data: blob:`, disallowing `https://avatars.githubusercontent.com`. GitHub OAuth sign-in is supported (`src/lib/security-headers.ts:46`, `e2e/security-headers.e2e.ts:51`), and Better Auth populates `user.image` with GitHub's avatar URL. Every E2E test in this diff uses `guestNotebook` (whose `user.image` is `null`), so the automatic CSP assertion in `e2e/fixtures.ts` never exercises a GitHub-authenticated user.
- **Concrete scenario:** A user signs in with GitHub and navigates to `/` or `/notebooks/[id]` -> the header/account menu renders `<img src={user.image}>` pointing to `https://avatars.githubusercontent.com/u/...` -> the browser blocks the image under `img-src`, leaving a broken avatar and emitting CSP violations on every page load.
- **What to check:** Check the account/header avatar component (not in this diff) to see whether `user.image` is rendered in an `<img>`. If it is, either omit/proxy it or allow `https://avatars.githubusercontent.com` in `img-src`.
- **Confidence:** medium (depends on whether the UI renders `user.image`).

---

#### 3. `src/lib/env.ts:45-85` — Empty-string `.env` values break optional and defaulted schemas unless `parseEnv` strips them

- **What is wrong:** `schemas.ai`, `schemas.docler`, and `schemas.limits` use `z.string().min(1).optional()` (`GEMINI_API_KEY`, `DOCLER_API_TOKEN`), `z.string().min(1).default(...)` (`MODEL_*`), `z.stringbool().default(false)` (`AI_MOCK`), and `z.coerce.number().int().positive().default(...)` (`MAX_*`). In Zod, an empty string `""` is not `undefined`: `.optional()` and `.default()` do not apply, `z.string().min(1)` and `z.stringbool()` reject `""`, and `z.coerce.number()` coerces `""` to `0`, which fails `.positive()`.
- **Concrete scenario:** A developer or operator copies `.env.example` to `.env` and leaves `DOCLER_API_TOKEN=` blank for an unauthenticated local Docler (or leaves `GEMINI_API_KEY=` blank when `AI_MOCK=1`, or leaves `MAX_UPLOAD_MB=` blank expecting the default `20`) -> `process.env.<VAR>` is `""` -> `doclerEnv()` / `aiEnv()` / `limitsEnv()` throws a Zod validation error at runtime.
- **What to check:** `parseEnv` earlier in `src/lib/env.ts` (outside this diff) — if it already converts `""` to `undefined` before `safeParse`, this is already handled.
- **Confidence:** low.
