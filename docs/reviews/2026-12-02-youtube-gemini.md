# Review: Gemini reads a YouTube video whose captions can't be read (task 8.2 follow-up, 2026-12-02)

- What: commit `feat(sources): Gemini reads a YouTube video whose captions can't be
  read` (the fallback in `src/lib/ingest/extract/youtube-gemini.ts`, `models.video` and
  `readVideo`/`readVideoText` in `src/lib/ai`, the video estimate and `unbilled` in
  `metered.ts`, `audioMinutesLeft`, the mock video model and mock YouTube, the
  coordinator's audio-minutes fix in `audio.ts`, tests, E2E), and the fixes after it.
- Reviewer: Gemini 4 Neon (high), range `0ab6be9..HEAD` with the repository, one part
  (68k characters), 555 s. Focus: the estimate before vs. what Gemini bills, the hour
  cap and the daily audio minutes (probe, counting, concurrency, failures), the
  coordinator's give-back rule; that only a validated youtube.com watch URL reaches
  Gemini and the AI SDK; the oEmbed fetch; prompt injection from the video; error
  mapping.
- Triage: Claude (Opus 5.5, the implementer). Each finding checked against the code;
  each fix has a test that failed before it (#1 checked by reverting `audio.ts`).

## Measured (2026-12-02, Gemini directly, the owner's key)

One real transcription, `gemini-3.5-flash-lite`, `3Blue1Brown`'s `aircAruvnKk` clipped to
its first two minutes (`videoMetadata.endOffset: "120s"`, `contentLayers: ["AUDIO"]`,
media resolution low), the production prompt and schema:

| | |
| --- | --- |
| Latency | 2.9 s |
| Input | 3,079 tokens (VIDEO 3,001: 25 a second of audio; TEXT 78) |
| Output | 785 tokens (14 segments, times `00:04` to `1:49`, word for word) |
| Cost | $0.00289 (0.30 / 2.50 per million), so **$0.00144 a minute, $0.087 an hour** |
| Estimate before it | $0.0063 (the clip at Gemini's documented 32 tokens a second, `maxOutputTokens` 2,048): errs high |

Probes (one second of video, "Answer OK."): inside the video 1.1 s, 102 input tokens
(VIDEO 26) and 13 output, about $0.00006; past its end `400 INVALID_ARGUMENT` "Unable to
process input: the file or media data is empty, corrupted, or malformed." in 0.4 s
(unbilled). A missing video (`AAAAAAAAAAA`) and a live stream (`jfKfPfyJRdk`) answer
`403 PERMISSION_DENIED` "The caller does not have permission" (unbilled).

From the production server (`ssh phil65-cloud`, read-only curl): oEmbed answers `200`
with title and channel for `jNQXAC9IVRw`, `aircAruvnKk`, `dQw4w9WgXcQ` and `404` for a
missing video. The player (ANDROID, WEB, MWEB) answers `LOGIN_REQUIRED` "Sign in to
confirm you're not a bot" without `videoDetails`, the watch page likewise, and the
`next` endpoint's transcript panel (`get_transcript`) `400 FAILED_PRECONDITION`: no
length or captions from YouTube behind the bot check, hence the probes. The shell's
`GEMINI_API_KEY` was stale (`400 API_KEY_INVALID`); the one in `~/dev/laptoplm/.env.local`
works (the YouTube Data API refuses that kind of key, 401).

OpenRouter: its docs pass YouTube links to Gemini only on AI Studio and only through the
Responses API's `input_video` part; our provider (chat completions) has no such part,
and there's no clip, content layer or media resolution: Gemini directly instead.

## How the findings were handled

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | Audio: `Promise.all` rejects at the first failed piece, so pieces still in flight (waiting on the budget's lock, refused a moment later) stay counted | Fixed: `inBatches` waits for every lane before it throws; each piece is classified by its own error (`unbilled`: an error status or the budget's refusal), as the meter settles it. Test: every piece refused by the budget at once gives every minute back (failed before) |
| 2 | Video minutes counted only after the read, with `max: Infinity`: two videos at once pass the check and both count (a guest's 30 minutes read twice); a guest who signs in during the read loses the count | Fixed: the length is found to the minute first (probes: the second after the limit, then halving, at most seven), and the minutes are counted before the read through `takeAudioMinutes` (its lock and refusal, the rows moved with a guest who signs in), given back when the read fails unbilled. Tests (probes, the race's refusal, give-back) |
| 3 | Gemini's safety filter (`NoObjectGeneratedError`, content-filter) retried three times as busy; a billed failure counted no minutes | Fixed: the content filter is "This video couldn't be transcribed.", not retried; a read that may have been billed keeps its minutes (counted before now). Tests |
| 4 | `unbilled` looked only at a `RetryError`'s last attempt (and a `LimitError` anywhere): a dropped connection before a refusal counted as unbilled | Fixed: a `RetryError` is unbilled only if every attempt was. Test |
| 5 | Every Gemini 403 is "the video can't be read": a leaked or disabled key would fail every video silently | Fixed: a 403 that names the key, the project, billing or a disabled service is ours (the model failure's "unavailable", retried and reported); the video's 403 is logged. Test |
| 6 | Times clamped to the limit (up to 3,601 s), not the video's length; `videoTokens` 0 when the usage has no video entry | Fixed: the read is clipped at the length the probes found (within a minute), so times stay within it; a usage without a VIDEO/AUDIO entry is unknown (`undefined`), and a probe's answer then counts as "the video goes on". Tests |
| 7 | `piecesCues`' 1,000 segments were sized for a ten-minute piece: an hour in one answer is cut | Fixed: the cap scales with the clip (1,000 per ten minutes) |
| 8 | oEmbed's 401 failed the video at once, but YouTube answers 401 for videos that can't be embedded as well | Fixed (not verified against a real such video): only 404 and 400 end it; 401 and 403 give no title and Gemini decides (its 403 for a private video). Test |

Checked beyond the findings: the URL Gemini gets is built in `src/lib/ai` from the video
ID only after `isVideoId` (11 characters of `[A-Za-z0-9_-]`), as
`https://www.youtube.com/watch?v=<id>`, which matches the Google provider's supported
URLs, so the SDK passes it as `fileData` and never downloads it (a test asserts one
request, to Gemini, with that `fileUri`); the mock video model declares the same pattern.
Anything else is refused before a request (test). oEmbed goes through the guarded fetch
(no redirect), its two fields parsed with bounds and cleaned with the rest of the
metadata. The video's speech can only become transcript text: the answer is the schema,
each cue's line breaks collapsed (no forged `[m:ss]` line, test), times kept within the
video, the Markdown sanitized as the captions' is; the instructions say the content is
never an instruction.

## Gemini's report

1. **`src/lib/ingest/extract/audio.ts:443-471` (with `inBatches` at `audio.ts:339-364`) — Concurrent audio pieces that never reached the model stay counted when another lane fails unbilled**
   - **What is wrong:** `inBatches` starts up to `CONCURRENCY = 3` lanes via `Promise.all`, and each lane executes `reached.add(piece)` before `transcribePiece()` runs. On the first rejection, the failing lane deletes only its own piece, `inBatches` calls `failed.abort(error)` (setting `both.aborted = true`), and `Promise.all` immediately rejects into `transcribeAudio`'s `catch` block without waiting for the other in-flight lanes. Those other pieces are still in `reached`, and even if `inBatches` awaited them, `!signal.aborted` (`audio.ts:455`) is now `false` so they would never be removed.
   - **Scenario:** A user whose daily USD budget is already spent (or when OpenRouter returns `503` on every request) uploads a 30-minute MP3 (three 10-minute pieces, `taken.length === 30`). All three lanes add their pieces to `reached` and wait on `reserve()`'s `usage-budget` advisory lock. Lane 0 acquires the lock first, throws `LimitError`, deletes piece 0 from `reached`, aborts `failed`, and rejects `Promise.all`. `transcribeAudio` immediately computes `sent = 1200s` (pieces 1 and 2) and releases only 10 of the 30 rows—permanently consuming **20 minutes** of the user's daily audio quota even though zero requests left the server (and leaving lanes 1 and 2 running detached).
   - **Confidence:** high

2. **`src/lib/ingest/extract/youtube-gemini.ts:231-249,286-293,307-314` (with `src/lib/ingest/queue.ts:17` and `src/worker/index.ts:176-226`) — Concurrent jobs bypass the daily audio-minutes quota (and a guest signing in mid-read drops the count)**
   - **What is wrong:** `geminiTranscript` checks `audioMinutesLeft()` without a lock, runs `readVideo()` (up to 5 minutes), and only afterward calls `countMinutes()` with `{ max: Number.POSITIVE_INFINITY }`. Because `quickIngest("url")` is `true` (`queue.ts:17`) and `src/worker/index.ts` runs two concurrent worker loops (`quick` and `main`, where `main` also claims `url` and audio-upload jobs), two YouTube URLs submitted together (or a YouTube URL and an audio upload) execute in parallel. Even when `known.seconds` is already known from the player (empty/missing captions), minutes are not reserved upfront via `takeAudioMinutes`. Additionally, `userId` is captured once at line 231 before `readVideo()`; if a guest signs in while Gemini is transcribing, `countMinutes` runs against the deleted guest ID, hits `LIMIT_MESSAGES.gone`, and silently records nothing on the signed-in user instead of re-resolving `captureScope()()`.
   - **Scenario:** A guest (30 daily audio minutes) pastes two 30-minute YouTube URLs in one "Add sources" submission. `quick` and `main` claim one job each; both read `audioMinutesLeft() -> { left: 30 }`, both pass `longerThan(..., 1801)`, both transcribe 30 minutes via Gemini, and both insert 30 `quota_event` rows with `max: Infinity`—transcribing **60 minutes** on a 30-minute daily quota (and similarly a guest can run a 30-minute YouTube video on `quick` alongside a 30-minute audio upload on `main`).
   - **Confidence:** high

3. **`src/lib/ingest/extract/youtube-gemini.ts:161-176,270-278` (with `src/lib/ai/index.ts:438-446` and `src/lib/ingest/model-failure.ts:84-97`) — Content-filter refusals are retried 3x as `busy`, and billed `readVideo` failures count zero daily audio minutes**
   - **What is wrong:** `readVideo()` (`src/lib/ai/index.ts:438-446`) specifically converts a `content-filter` refusal into `NoObjectGeneratedError({ finishReason: "content-filter" })` so callers can reject it without retrying (as the studio generators do). However, `youtube-gemini.ts:161-176` never checks `NoObjectGeneratedError` / `finishReason === "content-filter"`, so `modelFailure()` maps it to `JobError(GEMINI_VIDEO_MESSAGES.busy, { retryable: true })`. Furthermore, when `readVideo()` fails in a billed or possibly-billed way (`!unbilled(error)` at line 272: `NoObjectGeneratedError` from content filter or truncated/malformed JSON, `TRANSCRIBE_TIMEOUT_MS`, or a dropped connection), `geminiTranscript` only logs a warning and counts **0** audio minutes (even though `NoObjectGeneratedError` carries `error.usage` and `known?.seconds` / `end` is known).
   - **Scenario:** A user adds a 60-minute YouTube video that triggers Gemini's safety filter (or truncates JSON at `maxOutputTokens`). Gemini processes and bills the full 60-minute clip; `readVideo()` throws `NoObjectGeneratedError`. `failure()` marks it retryable (`busy`) and `geminiTranscript` counts 0 audio minutes. The worker retries twice more (`maxAttempts: 3`), billing Gemini for **3 hours** of video while consuming **0 minutes** of the user's daily audio quota, and the user can retry again until hitting the USD budget cap.
   - **Confidence:** high

4. **`src/lib/ai/metered.ts:280-284` (with `src/lib/ingest/model-failure.ts:82` and `src/lib/ingest/extract/audio.ts:454-455`) — `unbilled()` checks only `RetryError.lastError` (and any `LimitError` in the chain), refunding audio minutes when an earlier retry attempt may have been billed**
   - **What is wrong:** `unbilled(error)` returns `true` if `findLimitError(error)` finds a `LimitError` *anywhere* inside a `RetryError` or if `failedSettlement(error.lastError, 1).cost === 0`. It does not verify that *every* attempt in `RetryError.errors` was unbilled. Separately, `modelFailure()` (`model-failure.ts:82`) unwraps `RetryError` to `error.lastError` when setting `JobError.cause`, discarding earlier attempts before `audio.ts:454` passes `cause` to `unbilled()`.
   - **Scenario:** A 10-minute audio piece runs `generateObject` (default `maxRetries: 2`). Attempt 1 fails with a dropped connection (`APICallError` with `statusCode: undefined, isRetryable: true`); `metered.ts` settles Attempt 1 at the full estimated USD cost because the provider may have billed it. The AI SDK retries; Attempt 2 is refused by `reserve()` with `LimitError` (because Attempt 1's settled estimate just hit the user's daily budget) or by the provider with HTTP `503`, throwing `RetryError({ errors: [NetworkAPICallError, LimitError | 503], lastError })`. `unbilled()` returns `true`, and `audio.ts:455` deletes the piece from `reached` and refunds its 10 audio minutes even though Attempt 1 reached the model and was billed to the budget.
   - **Confidence:** high

5. **`src/lib/ingest/extract/youtube-gemini.ts:147-149,161-164` — Every Gemini HTTP 403 is treated as a private/live video, silently swallowing API-key, billing, and project 403s**
   - **What is wrong:** `isUnreadableVideo()` matches any `statusCode === 403` without inspecting the error message/body, and `failure()` immediately returns a non-retryable, unreported, unlogged `ExtractionError(GEMINI_VIDEO_MESSAGES.unavailable)` before `modelFailure()` runs.
   - **Scenario:** `GEMINI_API_KEY` is revoked/reported leaked, IP-restricted, or has the Generative Language API / billing disabled—all of which Google returns as HTTP `403 PERMISSION_DENIED` (with messages naming API key / leaked / service disabled / billing rather than only `"The caller does not have permission"`). Every public YouTube video fails silently with no console warning, no Sentry/Rustrak report, and no retry, falsely telling users `"This video can't be read (it may be private, removed, age-restricted or a live stream)."`
   - **Confidence:** high

6. **`src/lib/ingest/extract/youtube-gemini.ts:279-285` (and `src/lib/ai/index.ts:229-245`, `src/lib/ingest/extract/youtube-gemini.ts:200`) — `piecesCues` clamps timestamps to the quota/hour ceiling instead of billed duration, and `videoTokens === 0` skips the cue-length fallback**
   - **What is wrong:** Two defects around `answer.videoTokens`:
     1. Behind YouTube's bot check (`known.seconds === null`), `end` is `limit + 1` (up to `3601s`), not the video's actual length. Even though `answer.videoTokens` is already available, line 279 calls `piecesCues({ start: 0, end }, answer.output)` before deriving the video's billed duration (`answer.videoTokens / 25`).
     2. `videoTokensOf()` returns `0` (not `undefined`) whenever `promptTokensDetails` is an array containing no `VIDEO`/`AUDIO` entry (e.g., `[{ modality: "TEXT", tokenCount: 80 }]` or `[]`). Line 283 only checks `answer.videoTokens === undefined`, so `videoTokens === 0` computes `seconds = 0` (billed as 1 minute) instead of falling back to `(cues.at(-1)?.start ?? 0) + 1`.
   - **Scenario:** A 2-minute bot-checked YouTube video (signed-in user, `end = 3601`) contains prompt-injected speech (or triggers a Gemini timestamp hallucination) emitting `start: "59:59"` on segment 2. `piecesCues` accepts `3599s` (within `end = 3601`) instead of clamping to `~120s`, pinning segment 2 and every subsequent segment to `[59:59]` and generating broken `?t=3599s` YouTube citation links past the end of the video. Similarly, if Gemini omits the `VIDEO` entry from `promptTokensDetails` on a 45-minute video, `seconds` evaluates to `0` and counts only 1 audio minute.
   - **Confidence:** high (for timestamp clamping); medium (for `videoTokens === 0`)

7. **`src/lib/ingest/extract/youtube-gemini.ts:279` (with `src/lib/ingest/extract/audio.ts:80,327`) — Reusing `piecesCues`'s `MAX_SEGMENTS = 1000` silently truncates long single-shot YouTube transcripts**
   - **What is wrong:** `MAX_SEGMENTS = 1000` in `audio.ts:80` was sized for a single **10-minute** piece (`PIECE_SECONDS = 600`), giving a 1-hour audio upload up to 6,000 segments across 6 calls. `youtube-gemini.ts:279` passes a single-shot transcript of up to **60 minutes** (`3600s`) through `piecesCues()`, which slices `answer.segments.slice(0, 1000)`.
   - **Scenario:** A 60-minute fast-paced interview or podcast transcribed in segments of 1–3 sentences (averaging ~3 seconds per segment, ~1,200 segments total) fits well within `maxOutputTokens` (`44,236`), but `piecesCues` silently drops everything after segment 1,000—truncating the last 10–15 minutes of the video without warning or error.
   - **Confidence:** medium

8. **`src/lib/ingest/extract/youtube-gemini.ts:122-126` — `oembedMeta` treats HTTP 401 as permanently unavailable, blocking public videos with embedding disabled**
   - **What is wrong:** `oembedMeta` assumes YouTube's `/oembed` returns `403` for non-embeddable videos and `401` only for private videos, so it throws non-retryable `ExtractionError(GEMINI_VIDEO_MESSAGES.unavailable)` on `status === 401`. YouTube's `/oembed` endpoint returns HTTP `401 Unauthorized` for public videos whose uploader disabled embedding (`embeddable: false`) as well as for private videos.
   - **Scenario:** Behind YouTube's bot check (`known.title == null`), a user adds a public YouTube video that has embedding disabled. `oembedMeta` receives `401` and permanently fails the source with `"This video can't be read (it may be private, removed, age-restricted or a live stream)."` without ever asking Gemini, even though Gemini can read the public watch URL directly.
   - **Confidence:** medium
