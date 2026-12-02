# Review: a YouTube transcript Gemini refuses as recitation (2026-12-02)

- What: commit `fix(sources): a YouTube transcript Gemini refuses as recitation comes in
  as notes` (ten-minute pieces, `VideoRefusedError`, the notes retry, the mock video
  `recitation0`), and the fixes after it.
- Reviewer: Gemini 4 Neon (high), range `96dbe98..HEAD` with the repository, 425 s.
  Focus: the pieces and their times, the recitation retry, finish reasons, messages and
  retryability, the minutes, cost, prompt injection through the notes path.
- Triage: Claude (Opus 5.5, the implementer). Each fix has a test; #1 checked to fail
  without it.

## The production failure (2026-12-02)

`aircAruvnKk` (19 min) in production: YouTube's bot check, then Gemini's probes, then
the transcript call billed 28,145 input tokens and no output; the source failed 19 s
after the job started with "This video couldn't be transcribed." (the worker's log, read
with `docker logs`, shows no model-failure warning: the content-filter branch). The same
request locally, twice, Gemini directly, `gemini-3.5-flash-lite`:

| Call | Finish | Tokens in / out | Time |
| --- | --- | --- | --- |
| Whole video, transcript, temperature 0 | STOP, 130 segments to 16:27 | 28,145 / 5,277 | 13.2 s |
| The same again | **RECITATION**, nothing written | 28,145 / 0 | 11.0 s |
| 10:00 to 12:00, transcript | STOP, times 10:00 to 11:58 (the video's clock) | 3,143 / 888 | 2.7 s |
| 0:00 to 10:01, close paraphrase, temperature 0 | RECITATION | | 8.8 s |
| The same, temperature 1 | RECITATION | | 5.4 s |
| 0:00 to 10:01, notes per half minute, temperature 1 | STOP, 11 segments to 7:15 | / 1,012 | 3.1 s |

So Gemini's recitation check, at random, stops word-for-word transcripts of a well-known
video (and its close paraphrase); notes in its own words pass. About /bin/bash.03 for the six
calls together.

## How the findings were handled

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | A filter's stop after part of an answer fails the SDK's parse (`NoObjectGeneratedError`) before `readVideo` sees the finish reason: recitation skips the notes, safety turns into a retried "busy" | Fixed: `readVideo` keeps the step's raw finish reason (`onStepEnd`) and turns a content-filter parse failure into `VideoRefusedError` with it. Test (a partial JSON answer with RECITATION; failed before) |
| 2 | `pieceCues` decided "relative" per segment: a first time a second before the cut threw the whole piece to its end | Fixed: decided once per answer, relative only when its first time is more than a minute before the piece. Tests (09:59 in a piece from 10:00; a relative answer) |
| 3 | A recitation after three attempts was retryable: the job reran the whole video (and counted its minutes) twice more, ending in a quota message | Fixed: not retried by the job (the user can retry); the message says why |
| 4 | A recitation answer that arrived after the job was cancelled started the notes attempt anyway (a metered call) | Fixed: no further attempt once the signal is aborted. Test |

## Gemini's report

### 1. Mid-generation `RECITATION` / `SAFETY` stops throw `NoObjectGeneratedError` before `readVideo` can throw `VideoRefusedError` (High)

- **Location:** [src/lib/ai/index.ts:444-458](file:///home/phil65/dev/.laptoplm-worktrees/youtube-fix/src/lib/ai/index.ts#L444-L458) and [src/lib/ingest/extract/youtube-gemini.ts:215-223](file:///home/phil65/dev/.laptoplm-worktrees/youtube-fix/src/lib/ingest/extract/youtube-gemini.ts#L215-L223)
- **What is wrong:** `readVideo` assumes `sdkGenerateText` returns `result` whenever Gemini stops on a content filter *"with or without part of an answer"*. However, in the AI SDK ([node_modules/ai/dist/index.js:2381-2389](file:///home/phil65/dev/.laptoplm-worktrees/youtube-fix/node_modules/ai/dist/index.js#L2381-L2389)), `generateText` runs `outputSpecification.parseCompleteOutput(...)` whenever `lastStep.finishReason !== "tool-calls" && lastStep.text.length > 0` — which includes `finishReason === "content-filter"` with any partial text. When Gemini stops mid-JSON, `parseCompleteOutput` throws `NoObjectGeneratedError` (which does not carry `rawFinishReason`) **inside** `sdkGenerateText`, so line 456 is never reached. Because `youtube-gemini.ts` also removed its previous `NoObjectGeneratedError.isInstance(error) && error.finishReason === "content-filter"` branch from `failure()`, `NoObjectGeneratedError` falls through to `modelFailure` as a retryable `busy` error.
- **Concrete scenario:** While transcribing a 10-minute piece, Gemini emits partial JSON (`{"segments":[{"start":"00:00","text":"...`) and then halts mid-sentence with `finishReason: "RECITATION"` (or `"SAFETY"`). `sdkGenerateText` fails to parse the truncated JSON and throws `NoObjectGeneratedError`.
  - For a partial `RECITATION`: `readPiece` never catches `VideoRefusedError`, skips the `video_notes` retry loop, aborts sibling lanes in `inBatches`, and fails the job with retryable `"The transcriber is busy, try again."`.
  - For a partial `SAFETY` / `PROHIBITED_CONTENT` / `BLOCKLIST` / `SPII` stop: regresses from a non-retryable refusal to a retryable `busy` error, retrying the entire video up to 3 job attempts and burning quota/budget.
- **Confidence:** high

---

### 2. `pieceCues` treats slightly-early absolute timestamps as relative offsets, pinning the entire 10-minute piece to its end (High)

- **Location:** [src/lib/ingest/extract/youtube-gemini.ts:306-309](file:///home/phil65/dev/.laptoplm-worktrees/youtube-fix/src/lib/ingest/extract/youtube-gemini.ts#L306-L309)
- **What is wrong:** `pieceCues` decides absolute vs. relative timestamps **per segment** with `parsed < piece.start ? parsed + piece.start : parsed`, and then enforces monotonicity with `last = Math.min(Math.max(absolute, last), piece.end)`. Any absolute timestamp that falls even 1 second before `piece.start` (e.g., an opening sentence straddling a 10-minute clip boundary or minor model clock drift) is treated as a relative offset and shifted forward by `piece.start`, jumping `last` to the end of the piece and clamping every subsequent cue in that piece to `piece.end`.
- **Concrete scenario:**
  - Piece 2 is `{ start: 600, end: 1200 }` (10:00–20:00) or Piece 3 is `{ start: 1200, end: 1800 }` (20:00–30:00).
  - Gemini outputs absolute timestamps as instructed, starting with `{ start: "09:59", text: "..." }` on Piece 2 (or `{ start: "19:59", text: "..." }` on Piece 3), followed by `"10:05"`, `"10:30"`, …, `"19:45"`.
  - On the first segment, `599 < 600` yields `599 + 600 = 1199` (`19:59`) (on Piece 3, `1199 + 1200 = 2399`, clamped to `1800` / `30:00`), setting `last = 1199` (or `1800`).
  - Every subsequent segment in that 10-minute piece is clamped by `Math.max(absolute, last)` to `19:59` (or `30:00`), collapsing all timestamps and citation seek offsets for the entire 10-minute section to the piece's end.
- **Confidence:** high

---

### 3. `retryable: true` on `RECITATION` multiplies non-refunded audio-minute usage and replaces the recitation error with a quota error (Medium)

- **Location:** [src/lib/ingest/extract/youtube-gemini.ts:217-221](file:///home/phil65/dev/.laptoplm-worktrees/youtube-fix/src/lib/ingest/extract/youtube-gemini.ts#L217-L221)
- **What is wrong:** `readPiece` already retries a `RECITATION` piece twice as `video_notes` (3 billed calls total), and on failure `geminiTranscript` intentionally keeps the audio minutes for all pieces in `reached`. Returning `ExtractionError(GEMINI_VIDEO_MESSAGES.recitation, { retryable: true })` causes the job queue (`maxAttempts = 3`) to automatically rerun the entire video from scratch (probes + `takeAudioMinutes` + all pieces) up to two more times.
- **Concrete scenario:** A guest (`GUEST_AUDIO_MINUTES_PER_DAY = 30`) adds a 20-minute video whose piece triggers `RECITATION` on all 3 `readPiece` attempts.
  - Job attempt 1 takes 20 minutes; both 10-minute pieces run concurrently (`CONCURRENCY = 3`) and stay in `reached`, so 0 minutes are given back.
  - Because `retryable: true`, the worker schedules attempt 2. `audioMinutesLeft` now reports only 10 minutes remaining (`limit = 600` s), `videoLength` returns `null`, and `geminiTranscript` fails permanently with `overMinutes` (`"This video is longer than what's left of the 30 minutes of audio you can add a day (10 minutes). Sign in for more."`).
  - The user never sees the recitation message (even though it already failed 3 attempts), their daily audio quota is exhausted by one video, and for a signed-in user (180 min/day) a 60-minute video burns up to 180 minutes of quota and 3× the API cost across 3 job attempts (up to 9 billed calls on the failing piece plus 3× sibling pieces) instead of letting the user retry manually later.
- **Confidence:** high

---

### 4. `readPiece` starts a new metered `video_notes` retry even after `signal` is already aborted (Medium)

- **Location:** [src/lib/ingest/extract/youtube-gemini.ts:373-382](file:///home/phil65/dev/.laptoplm-worktrees/youtube-fix/src/lib/ingest/extract/youtube-gemini.ts#L373-L382)
- **What is wrong:** When `error instanceof VideoRefusedError && error.recitation`, the `catch` block executes `continue` before reaching `if (signal.aborted) throw signal.reason;`. If the job or a sibling lane in `inBatches` aborted `signal` while that attempt was in flight, `readPiece` immediately launches the next attempt in `ATTEMPTS` with an already-aborted `abortSignal`. Because `sdkGenerateText` does not short-circuit on `abortSignal.aborted` before calling `stepModel.doGenerate` ([node_modules/ai/dist/index.js:1999-2012](file:///home/phil65/dev/.laptoplm-worktrees/youtube-fix/node_modules/ai/dist/index.js#L1999-L2012)), `metered.ts` reserves the call's full estimate via `meter.start`, `doGenerate` rejects with `AbortError`, and `failedSettlement` settles the aborted call at `{ cost: estimate }` rather than `0`.
- **Concrete scenario:** A 30-minute video runs 3 pieces concurrently in `inBatches`. Piece 0 fails with `SAFETY` (or `LimitError`, or the worker aborts the job), so `inBatches` aborts `laneSignal`. Piece 1's in-flight attempt 1 returns `VideoRefusedError("RECITATION")`. `readPiece` hits `continue` without checking `signal.aborted`, enters attempt 2 (`video_notes`) with an already-aborted signal, and `metered.ts` charges the full estimated piece cost (~$0.026 on `gemini-3.5-flash-lite`) against the daily budget for a retry that was already cancelled.
- **Confidence:** high
