# M7 security review: limits and operations, the fixes (2026-12-02)

- What: the findings of the LIMITS group of the pre-launch security review:
  `security/limits.md` (Opus) without LIMITS-4 (accepted by the owner) and
  LIMITS-7 (the auth group's), AUTH-3 and AUTH-4 of the auth report, the
  Gemini limits audit (`security/gemini-limits.md`) without its body-size
  items, and the Gemini auth audit's #2 and #3 (a guest's move into an
  account). Both reports are copied next to this file, as they were.
- Commits: `d6a70a3` (the fixes), `dc5929c` (the fixes of their review).
- Implementer and triage: Claude (Opus 5.5). Each finding was checked
  against the code first; every fix has a test that failed before it.
  docling's page range was checked against docler 2.5.3's converter code
  (the API's config adapter with `page_range` `1-2` and `1-300` on a 4-page
  PDF); the compose changes against a fresh image (Chromium, ffmpeg and a
  Marp deck under `cap_drop: ALL`, `no-new-privileges` and the pids limit;
  the healthcheck against a stale heartbeat: alive at 60 s, the worker killed
  and the container exited at 120 s).

## The findings and their outcomes

| ID | Source | Severity | Outcome | Commit |
| --- | --- | --- | --- | --- |
| LIMITS-1 | Opus limits | high | Fixed: a job records the owner it was queued for (`job.owner_id`, set at enqueue from the payload in the caller's transaction); its calls count to the current owner of what it works on, or to that owner once it's gone. The ingest job stops after the extraction when its source was removed (no embeddings, no summary). Tests: a job whose notebook is deleted mid-run (its call is the guest's, not nobody's); ingest removed during extraction makes no model call | `d6a70a3` |
| LIMITS-2 | Opus limits | high | Fixed: all guests together have a daily cap (`usage.guest`, set at reservation; `GUESTS_DAILY_BUDGET_USD`, checked in the reservation's locked transaction). New defaults: `DAILY_BUDGET_USD` 10, guests 4, so signed-in users keep 6. A guest's rows stay guests' after signing in. Tests, also concurrent: 4 guests reserving at once, 2 fit | `d6a70a3` |
| LIMITS-3 | Opus limits | high | Fixed: the queue takes turns between owners (the next job is the oldest of the owner whose last claim, `job.claimed_at`, is the longest ago; never claimed first), tested for order and with 6 concurrent claimers; guests may have 3 studio outputs in progress (`GUEST_MAX_ACTIVE_STUDIO_OUTPUTS`); a docler timeout counts at least the cost of the page cap; docling reads at most `DOCLER_MAX_PAGES` (300) pages through docler's `page_range`. Left open: a second worker process for ingestion, and docler's own concurrency limit and cancellation (in docler: a conversion runs in a thread it can't stop) | `d6a70a3`, `dc5929c` |
| LIMITS-4 | Opus limits | high | Accepted by the owner (the self-hosted runner stays, collaborators are trusted) | |
| LIMITS-5 | Opus limits | medium | Fixed: a per-user cap on stored uploads (`GUEST_MAX_STORAGE_MB` 100, `USER_MAX_STORAGE_MB` 1000; failed sources count until removed), checked early and under a per-user lock in the upload's transaction (test: 6 parallel uploads into two notebooks, 3 fit); an upload that fails on its content (damaged, protected, no text, timed out) loses its file (`fileKey` cleared, the file removed unless a copy names it), one refused by a busy service or the budget keeps it; copies limited a day (AUTH-4). Left open: a sweep of idle guests, a disk alert, studio outputs' files in the cap (bounded by the daily counts, presentations now among them) | `d6a70a3` |
| LIMITS-6 | Opus limits | low | Fixed: CI's Postgres services publish on `127.0.0.1::5432`. To confirm in the first CI run: `job.services.postgres.ports['5432']` still resolves (the runner reads `docker port`) | `d6a70a3` |
| LIMITS-7 | Opus limits | low | The auth group's (body sizes) | |
| LIMITS-8 | Opus limits | low | Fixed: the worker's healthcheck kills the worker process after 90 s without a heartbeat (unhealthy after 30 s as before); tini exits and the restart policy takes over. The worker removes a stale heartbeat when it starts | `d6a70a3`, `dc5929c` |
| LIMITS-9 | Opus limits | low | Fixed in compose, no server change: the worker gets `BETTER_AUTH_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `POSTGRES_PASSWORD` empty (empty counts as unset), the app `DOCLER_API_TOKEN` and `POSTGRES_PASSWORD`, migrate everything but the database URL. ffmpeg and ffprobe run with a minimal environment (test) | `d6a70a3` |
| LIMITS-10 | Opus limits | info | Fixed for the actions (pinned by commit, the version next to each). Left open: the base images by digest (`oven/bun`, `pgvector/pgvector`), which needs a way to update them | `d6a70a3` |
| LIMITS-11 | Opus limits | info | No change: one NAT's guests sharing a bucket is the per-IP limit working (GitHub sign-in stays open); a retry not counting against the daily output counts is by decision and bounded by the share, which LIMITS-1's fix makes hold | |
| AUTH-3 | Opus auth | medium | Fixed: the guests' cap (LIMITS-2), and guest sign-ins counted per IPv6 /56 instead of /64 (test: a limit's worth of /64s in one /56 share it, the next /56 doesn't) | `d6a70a3` |
| AUTH-4 | Opus auth | medium | Fixed: copies a day per user (`GUEST_COPIES_PER_DAY` 5, `USER_COPIES_PER_DAY` 20), counted in the copy's transaction, also after deleting the copy (test) | `d6a70a3` |
| Gemini limits #1 | Gemini limits | high | Fixed: LIMITS-1 | `d6a70a3` |
| Gemini limits #2 | Gemini limits | high | The input group's (INPUT-2, INPUT-5: extracted text and docler's answer uncapped) | |
| Gemini limits #3 | Gemini limits | high | Fixed: LIMITS-3 (fair queue, docler timeouts counted). Not done: each URL counted against the rate and URL timeouts made non-retryable; with turns between owners, a user's stalling URLs cost the others one job's wait, not the queue's | `d6a70a3` |
| Gemini limits #4 | Gemini limits | high | Fixed: (1) failed uploads' files, (2) the storage cap (LIMITS-5), (4) presentations counted a day (`GUEST_PRESENTATION_PER_DAY` 5, `USER_PRESENTATION_PER_DAY` 20; test). (3) the move's notebook cap: rejected again, see Gemini auth #2. Not done: a cap on all studio outputs of a notebook (the daily counts bound them) | `d6a70a3` |
| Gemini limits #5 | Gemini limits | medium | Fixed: new notes and saved answers count against a per-minute rate (`rate:notes`), edits that index again against their own (`rate:note-edits`, 6 times the routes' rate, so the editor's saves after each pause pass), copies a day (AUTH-4), failed jobs pruned after 30 days. Rejected: cancelling queued jobs on delete; a job whose source, output or notebook is gone ends at its first query, without a model call (tests in `ingest/job.test.ts`, `studio-outputs/job.ts`'s `progress`), and the queue's turns keep them to their owner's share of the worker | `d6a70a3`, `dc5929c` |
| Gemini limits #6 | Gemini limits | medium | Left to the auth group: concurrent slow uploads are the request bodies' item (AUTH-2, LIMITS-7) | |
| Gemini limits #7 | Gemini limits | medium | Fixed: (1) LIMITS-9 and ffmpeg's environment; (2) `cap_drop: [ALL]`, `no-new-privileges`, `pids_limit: 1024` for app and worker (checked with Chromium, ffmpeg and a Marp render); (3) CI's token `contents: read`, `bun install --ignore-scripts` (no dependency has an install script; the image does the same), actions pinned. Not done: `cpus` limits and a sized tmpfs for `/tmp` (the host's balance is the coordinator's to set) | `d6a70a3` |
| Gemini auth #2 | Gemini auth | high | Rejected again (as in review 6.1 #8): refusing the link in the OAuth callback would lose the guest's notebooks, and capping the move would drop some of them. What the move can add is bounded now: a guest has at most 3 notebooks and 3 outputs in progress, the moved notebooks' files count against the account's storage cap, their outputs only take the owner's own turns in the queue, and guests are 5 an hour per IP | |
| Gemini auth #3 | Gemini auth | high | (2) Fixed: chat and report calls count to the notebook's current owner, the user if it's gone (test: the guest signs in during an answer, the later calls are the account's); a call for a user that no longer exists is refused rather than counted to nobody (test). (1) Rejected again (review 6.1 #3(c)): Better Auth deletes the guest outside our transaction; what a guest writes in that window of one OAuth callback is their own, and spending stays in the day's total. Disabling `/delete-anonymous-user` is the auth group's (Gemini auth #1) | `d6a70a3`, `dc5929c` |

## For the coordinator

- Server `.env`: nothing needed. Production sets none of the budget's
  variables, so the new defaults apply: `DAILY_BUDGET_USD=10`,
  `GUESTS_DAILY_BUDGET_USD=4`, `GUEST_DAILY_SPEND_USD=1` (unchanged). For the
  review weeks, consider `GUEST_DAILY_SPEND_USD=0.5` (eight guests fill the
  guests' cap instead of four).
- Caddy: nothing from this group (the body-size limit is LIMITS-7's).
- docler (its own repository): a concurrency limit and stopping a
  conversion whose client went away (a subprocess instead of a thread).
- Migration `0013_glorious_hairball.sql` (additive: `job.owner_id`,
  `job.claimed_at`, `usage.guest`, one index). Jobs queued before it have no
  owner: they go first, and their calls count as before.

## Gemini's review of the fixes

Gemini 4 Neon (high), range `01b986b..d6a70a3` with the repository, without
the migration's snapshot. Focus: whether each fix closes its finding, and
regressions.

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | A restarted container keeps `/tmp`: the old heartbeat looks stale and the healthcheck kills the new worker before its first touch, in a loop; a failed `kill` stops the scan | Fixed: the worker removes the heartbeat when it starts (the check then only reports "not healthy yet"); the kill is in a `try` |
| 2 | A timed-out conversion is settled at the size's guess: a small PDF with slow pages costs a fraction of a cent for 5 minutes of docler | Fixed: a timeout costs at least the page cap's price (300 pages, $0.15), so a guest's $1 share allows six (test) |
| 3 | After a guest signs in and deletes what a stream or job works on, the fallback is the deleted guest, counted to nobody, past every share | Fixed: `reserve` refuses a named user that no longer exists (the owner lookup finds the account for anything that moved); calls for nobody (no user named) still count to the day's total only (test) |
| 4 | `updateNote` isn't rate-limited: edits across hundreds of notes queue an index job each | Fixed: edits that change the text count against `rate:note-edits` (6 times the routes' per-minute rate), in the edit's transaction, so a refused edit isn't saved and the editor sends it again with its next save (test) |

Gemini's report:

### 1. [HIGH] Stale `/tmp/worker-heartbeat` survives container restart and lets the healthcheck `SIGKILL` a restarting worker

- **Where:** compose.yml:143-156, src/worker/index.ts:143-150, src/worker/index.ts:184-189
- **What is wrong:** `laptoplm-worker` writes `/tmp/worker-heartbeat` to the container's writable rootfs (there is no `tmpfs` on `/tmp`), and `src/worker/index.ts` neither removes nor touches it at startup — it is only written on the first `onTick()`, after `listen()`, `reap()`, and `sweep()` finish (src/lib/jobs/worker.ts:113-176). When Docker restarts the same container (`restart: unless-stopped` after a healthcheck kill, `docker stop`/`start`, or host reboot), `/tmp/worker-heartbeat` retains its pre-restart `mtimeMs` (already `> 90000` ms old). Docker executes the healthcheck every `interval: 10s` even during `start_period: 20s` (`start_period` only ignores non-zero exit codes, not side effects of the command). Also, `process.kill(Number(pid), 'SIGKILL')` is not wrapped in `try/catch`, so an `ESRCH` from a process exiting mid-scan aborts the loop before reaching the worker PID.
- **Concrete scenario:**
  1. The worker wedges; after 90 s the healthcheck kills it with `SIGKILL`, `tini` exits, and Docker restarts the same container with `/tmp/worker-heartbeat` still `> 90 s` old.
  2. On startup, `listen()` + `reap()` + `sweep()` takes > 10 s (e.g., Postgres is recovering after a host reboot, or `reap()`/`reconcile` processes failed jobs), still well inside `start_period: 20s`.
  3. At `t = 10 s`, the healthcheck runs, sees `age > 90000` from the pre-restart file, and immediately `SIGKILL`s the healthy restarting worker. Because `/tmp/worker-heartbeat` is never unlinked, every subsequent restart hits the same stale file and gets `SIGKILL`ed at 10 s in a crash loop.
- **Confidence:** high

### 2. [HIGH] Small slow PDFs bypass LIMITS-3's timeout settlement cost

- **Where:** src/lib/ingest/extract/index.ts:123-128, :171, :189
- **What is wrong:** On a `docler` timeout (`DOCLER_TIMEOUT_MS = 5 min`), `convertBytes` settles the usage row for `estimate = pagesCost(guessPages(bytes.byteLength))`, where `guessPages` assumes 1 page per 50 KB (`PAGE_PRICE = $0.0005`). A crafted PDF's conversion time in docling is not bounded by its compressed byte size: compressed/vector-heavy/OCR-triggering PDFs can easily pack hundreds of slow pages into `<= 50–200 KB`, so settling at `estimate` charges a fraction of a cent for 5+ minutes of worker and docler CPU time.
- **Concrete scenario:**
  1. An anonymous guest uploads a `<= 50 KB` crafted PDF (e.g., up to 300 compressed/vector-heavy or OCR-heavy pages) that takes > 5 minutes in docling.
  2. `guessPages(50_000)` returns `1`, so `estimate` is `$0.0005`. After 5 minutes `client.convert` throws `MESSAGES.timeout` (while docler's thread keeps running) and `metered` settles the call for `$0.0005`.
  3. Against `GUEST_DAILY_SPEND_USD = $1.00`, a single guest can repeat this up to **2,000 times** (~7 days of continuous 5-minute worker/docler timeouts) before exhausting their daily share, leaving the LIMITS-3 slow-PDF DoS vector open.
- **Confidence:** high

### 3. [MEDIUM] Deleted-guest fallback still turns running jobs' and chat/report streams' calls into nobody's (`userId: null, guest: false`)

- **Where:** src/lib/jobs/worker.ts:292-296, src/lib/chat/answer.ts:243-248, src/lib/studio/reports.ts:364-369, src/lib/usage/scope.ts:82-89, src/lib/usage/budget.ts:126, :163-176
- **What is wrong:** `resolveState` falls back to `scope.userId` when `scope.owner()` returns `null`. In `runJob`, `scope.userId` is the static in-memory `job.ownerId` from `claim()`, ignoring that `moveGuestData` (src/lib/notebooks/link.ts:43-47) updated `job.owner_id` in Postgres when a guest signed in; in `chatResponse` and `reportResponse`, `scope.userId` is likewise the original `guest.id`. When the guest signs in (`onLinkAccount` moves their data and Better Auth deletes the guest `user` row) and the notebook/source/output is then deleted mid-flight, `scope.owner()` returns `null`, `resolveState` returns the deleted `guest.id`, and `reserve()` sees `tier.known === false` in `tierOf(tx, call.userId, true)`. Because `refusal()` skips all per-user and guest-pool checks for `!tier.known`, `reserve()` records `{ userId: null, guest: false }` — bypassing `guestDaily`, `userDaily`, and `guestsDaily`.
- **Concrete scenario:**
  1. An attacker with one GitHub account starts a guest session, creates a notebook with a source, and starts a multi-step chat answer (up to `MAX_STEPS = 6` LLM steps plus search embeddings; `writeAnswer` never re-checks notebook existence until `storeAnswer` at the end) — or starts a job that is claimed with `job.ownerId = guest.id`.
  2. While the stream/job is running, the attacker signs in with their existing GitHub account (`onLinkAccount` runs `moveGuestData(guest.id, account.id)` and Better Auth deletes `guest.id`), then immediately deletes the notebook (`deleteNotebookAction`).
  3. Every remaining model call in that chat stream (or in the job before its next existence check) resolves `owner()` to `null`, falls back to deleted `guest.id`, hits `tier.known === false` in `budget.ts:163`, skips both `guestsDaily` and `userDaily`, and bills `userId: null, guest: false` against `DAILY_BUDGET_USD` alone. Because anonymous sessions can be linked into the same existing GitHub account repeatedly, this reopens LIMITS-1.
- **Confidence:** high

### 4. [MEDIUM] `updateNote` remains unthrottled and bypasses the `"notes"` rate limit, allowing rapid `ingest` job flooding

- **Where:** src/lib/notes/queries.ts:211-213, :421-474
- **What is wrong:** `takeRate(userId, "notes", ...)` is only enforced in `insertNote` (`createNote`, `saveAnswerAsNote`). `updateNote` enqueues an `ingest` job via `queueIndexing(tx, updated.sourceId)` (src/lib/notes/queries.ts:471) on every text change with `REINDEX_DELAY_MS = 3000` and per-source `dedupeKey: ingest:${sourceId}`, without any rate limit or budget check. While fair queuing isolates other users' latency, `updateNote` still lets a single user flood the `job` table and worker with indexing jobs far above `requestsPerMinute`.
- **Concrete scenario:**
  1. A guest creates up to 300 notes (100 per notebook × 3 notebooks) within the 10/min creation rate, or a signed-in user creates notes across notebooks.
  2. The user calls `updateNoteAction` across all 300 distinct notes every 3.1 seconds (even after exhausting `GUEST_DAILY_SPEND_USD` / `GUESTS_DAILY_BUDGET_USD`).
  3. Because each note has a distinct `sourceId`, `dedupeKey` does not coalesce across notes, enqueuing up to **300 `ingest` jobs every ~3 seconds** (~6,000/min) with zero rate limiting — churning the worker and accumulating `failed` rows in `job` for 30 days (`FAILED_RETENTION_MS`) until `pruneDone` removes them.
- **Confidence:** high
