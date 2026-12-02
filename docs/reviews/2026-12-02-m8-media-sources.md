# Review: YouTube videos and audio files as sources (tasks 8.2, 8.3, 2026-12-02)

- What: commit `feat(sources): YouTube videos and audio files as sources, cited by
  time` (YouTube captions through the player API, audio transcription with
  ffprobe/ffmpeg and the fast model, transcript times, `chunk.start_seconds`, the
  `seconds` of citations, icons, the dialog's hints, mocks, tests), fixes in the
  commit after it.
- Reviewer: Gemini 4 Neon (high), range `308fc75..HEAD` with the repository, in two
  parts (the diff is 160k characters): the server side (`src/lib/ingest`, `fetch`,
  `sniff`, `audio`, `usage`, `ai`, `env`, `storage`, `sources`, no tests; 822 s) and
  the UI, citations and docs (`src/app`, `search`, `studio`, `studio-outputs`,
  `presentation`, `chat`, the schema, E2E, the migration; 582 s). Focus: SSRF and
  the guarded fetch's new POST, parsing YouTube's answers, audio decoding in
  subprocesses, cost and the audio-minutes quota; citations end to end, the
  YouTube link, old stored data.
- Triage: Claude (Opus 5.5, the implementer). Each finding checked against the
  code; #3 reproduced with ffmpeg (a 2 s WAV encodes to 2.069 s of MP3; an M4A with
  its audio 2,000 s after a one-frame video: ffprobe says 2,001 s, the encoded MP3
  is under 2 s), #4 with the real sanitizer (a nested link of four levels escapes
  every bracket of the transcript). Each fix has a test that failed before it.

## Checks from the production server (2026-12-02)

`ssh phil65-cloud`, read-only curl:

- The web client's caption tracks (`exp=xpe` in their URLs, the watch page's
  `captionTracks`) answer `200` with an empty body: the proof-of-origin token wall.
- The Android client's player answer has tracks without `exp=xpe`, and its json3
  track answered with captions, for `dQw4w9WgXcQ`.
- For most other videos (`jNQXAC9IVRw`, `9bZkp7q19f0`, `aircAruvnKk`, `kCc8FmEb1nY`,
  `zjkBMFhNj_g`) every client tried (ANDROID, ANDROID_VR, IOS, TVHTML5, WEB, and the
  plain watch page) answers `LOGIN_REQUIRED`, "Sign in to confirm you're not a bot".
  The same requests from a residential address get `OK`. So in production most
  videos fail with "We couldn't read this video's captions." (handled: the bot check
  is that message, not "unavailable"). Getting them anyway needs something outside
  this task: cookies of a signed-in account (the brief says no), a residential
  proxy, or handing the URL to Gemini (it fetches YouTube itself; a model call per
  video, priced by its length). Left to the owner.

The one real transcription call (OpenRouter, `google/gemini-3.5-flash-lite`, 60 s of
speech as our 32 kbit/s MP3): 2.9 s, 1,748 input and 400 output tokens, $0.0015
(OpenRouter's figure), so about $0.0015 a minute, $0.09 for an hour. A first attempt
was refused by Google with 400 ("schema produces a constraint that has too many
states"): the transcript schema's `maxItems`/`maxLength` bounds; they moved into
code (`piecesCues`), then the call went through.

## How the findings were handled

| # | Finding | Outcome |
| --- | --- | --- |
| S1 | The audio minutes are counted before transcription and counted again on every retry: a busy model on one piece fails a guest's retry as over the daily quota | Fixed: when the transcription fails, its minutes are given back (`releaseQuota` with the rows `takeQuota` now returns; main's `releaseQuota` takes a list). What the model calls cost before the failure stays in the budget. A retry after a failure later in the job (embeddings, summary) still counts its minutes again: that transcription did run. Test |
| S2 | `takeQuota` neither checks nor locks the user: a guest who signs in while the file decodes gets an FK violation (an unexpected error, retried) or rows cascade-deleted instead of moved | Fixed for the audio minutes: `takeAudioMinutes` locks the user `FOR KEY SHARE` in the count's transaction, as the budget's `reserve` does, and refuses with "The account this was for no longer exists." when the user is gone (a `LimitError`: the job fails with it, the file stays). The other callers of `takeQuota` run in requests, while the user is there. Test |
| S3 | The length comes from the segment list's times: the MP3 encoder's padding bills an exact 30:00 as 31 minutes and refuses an exact hour; a container's start offset inflates the length | Fixed: the length is the encoded bytes (constant 32 kbit/s, 4,000 bytes a second), the pieces' times their running sum; a second's slack on the cap and on the minutes (`ceil((s − 1) / 60)`); ffmpeg stops at the cap plus two seconds, so a lying header is still caught. Tests: exactly at the cap passes, the delayed M4A (fixture `delayed.m4a`) is under 2 s, the lying ffprobe still refuses |
| S4 | The sanitizer's fallbacks escape brackets (`\[0:00]`), and then `timeMarks` finds no times: one hostile caption takes every citation's time | Fixed: a line's time may have its brackets escaped, once or more (only this module starts a line, so it is still ours). Test through the real `sanitizeMarkdown` with the nested-link caption and 300 unbalanced brackets |
| S5 | A player answer without `playabilityStatus` (an error envelope, a changed API) reads as OK and fails for good with "no captions"; the player's refusals show the guarded fetch's page messages | Fixed: no status is YouTube's trouble ("YouTube didn't answer as expected, try again later.", retried); every refusal of the player request says that too, retryable as the guarded fetch decided. Tests |
| S6 | YouTube's default caption track is looked up by its index in the filtered list | Fixed: the track is taken from the list as sent, before filtering, and handed to `chooseTrack` as a track. Test |
| S7 | The caption track's allowlisted URL can redirect anywhere (still only to public addresses) | Fixed: the guarded fetch has `noRedirects`; the track's fetch uses it, a redirect (a consent or "sorry" page) is the unreadable-captions message. Tests (the fetch, the track) |
| U | UI, citations, docs: "No findings." | Nothing to do |

Checked beyond the findings: the caption fetch and the player both go through the
guarded fetch (the address rules on every hop; the POST follows no redirect and sends
only our own JSON); the json3 and player answers are parsed with bounds (tracks, events,
segments, string lengths) and the track URL only on `https://www.youtube.com/api/timedtext`;
a cue can't start a line (line breaks collapsed), so it can't forge a time; ffprobe and
ffmpeg get the demuxer of the sniffed type, `-protocol_whitelist file`, server-made
paths in a temporary directory removed in `finally`, a timeout, a 512 MB memory limit
and no secrets in their environment.

## Gemini's report (server part)

1. **src/lib/ingest/extract/audio.ts:409-427** (with src/lib/ingest/job.ts:374-432) — **Daily audio-minutes quota is committed before transcription and re-charged on every retry**
   - **What is wrong:** `transcribeAudio()` calls `takeAudioMinutes(userId, seconds)` in its own committed transaction before any model call runs, with no per-source/per-job idempotency and no rollback on failure. Because the ingest job has `maxAttempts: 3` and re-runs `extract()` from scratch on any retryable failure — a 503 or `PIECE_TIMEOUT_MS` on any piece, a transient failure later in `embed()` or `summarize()`, or a worker shutdown releasing the lease — every retry bills the full recording's minutes again (in addition to re-transcribing all already-completed pieces). Likewise, if piece 0 is immediately rejected by the daily USD budget or the source was deleted while `decodeAudio()` ran, the full minute quota has already been consumed for zero output.
   - **Scenario:** A guest (`GUEST_AUDIO_MINUTES_PER_DAY = 30`) uploads a 20-minute MP3. Attempt 1 decodes it, commits 20 `audio-minutes` rows, transcribes piece 1, and hits a transient 503 on piece 2 (or later in `embed()`/`summarize()`). The worker automatically runs attempt 2: `transcribeAudio()` calls `takeAudioMinutes(userId, 1200)`, sees `20 + 20 = 40 > 30`, catches `LimitError`, and throws a non-retryable `JobError` (`audio.ts:418`). One transient error permanently fails the upload as over daily quota instead of succeeding on retry; for shorter files or signed-in users, retries silently double/triple-charge both the daily minutes quota and transcription spend.
   - **Confidence:** high

2. **src/lib/usage/limits.ts:130-170** (and src/lib/usage/limits.ts:221-243, called from src/lib/ingest/extract/audio.ts:411-420) — **`takeQuota` does not check or lock `user` (`FOR KEY SHARE`), risking FK-violation crashes and lost quota rows when a guest signs in or is deleted during audio decoding**
   - **What is wrong:** `quota_event.user_id` references `user.id` (`ON DELETE CASCADE`). Unlike `reserve()` in src/lib/usage/budget.ts:96-114 (which locks `schema.user` `FOR KEY SHARE` and throws `LimitError` if the user is gone), `takeAudioMinutes` resolves `userTier(userId)` outside the transaction (returning `"guest"` if the user is gone) and `takeQuota` directly inserts into `quota_event` without locking or verifying `user`.
   - **Scenario:** Guest `G` uploads an audio file; the worker claims the job (holding `job.ownerId = G` in memory) and runs `decodeAudio()`. While decoding, `G` either (a) deletes the source and then signs in (Better Auth runs `moveGuestData(G, U)` and deletes user `G`; `jobOwner` returns `null`, so `captureScope()()` falls back to the deleted `G`), or (b) signs in between `audio.ts:411` and `limits.ts:167`. `takeQuota` executes `INSERT INTO quota_event` for deleted `G` and fails with a PostgreSQL FK violation (`23503`), which `audio.ts:416` (`findLimitError`) does not catch — causing `worker.ts` to report an unhandled error and retry the job. If `takeQuota` inserts for `G` right after `moveGuestData` updates `quota_event` and right before Better Auth deletes `G`, those quota rows are cascade-deleted instead of moved to `U`.
   - **Confidence:** high

3. **src/lib/ingest/extract/audio.ts:285-290** (with src/lib/ingest/extract/audio.ts:409 and src/lib/usage/limits.ts:228) — **MP3 encoder padding rejects exact-cap/exact-minute recordings and container audio offsets inflate `pieces.csv` `end` times**
   - **What is wrong:** `decodeAudio()` derives the recording's length solely from `pieces.csv`'s last `end` timestamp (`total = list.at(-1)?.end ?? 0`), then enforces `total > maxSeconds` strictly and passes `total` into `takeAudioMinutes` (`Math.ceil(seconds / 60)`). Two concrete failures follow (both reproduced with the installed `ffmpeg 8.0.1`):
     1. `libmp3lame` adds ~69 ms of encoder delay/frame padding (e.g., a `60.000000 s` WAV produces `part-000.mp3,0.000000,60.069063`). Every exact-minute recording is therefore billed +1 minute (`Math.ceil(60.069 / 60) = 2`), an exact 30:00 recording is billed 31 minutes, and an exact 60:00 recording passes `ffprobe` (`3600.0 <= 3600`) and then fails `decodeAudio` as too long (`3600.069 > 3600`).
     2. For M4A/MP4 files whose audio track has a non-zero start offset relative to a video track (e.g., edit list / `itsoffset`), `ffmpeg`'s `segment` muxer writes the offset end PTS into `pieces.csv` even though the encoded MP3 only contains the actual audio samples (a 1-second audio track delayed by `2000 s` produces a 4,788-byte `part-000.mp3` with `pieces.csv` `part-000.mp3,0.000000,2001.058000`).
   - **Scenario:** A guest with a full 30-minute daily quota uploads a valid `30:00.000` (1800 s) WAV/M4A. `pieces.csv` reports `end = 1800.069063`, `takeAudioMinutes` computes `31` minutes, and the upload is refused as over the 30-minute daily limit. Similarly, a `60:00.000` recording is rejected with `AUDIO_MESSAGES.tooLong` after full decoding. A user uploads an M4A with 1 s of video at `t=0` and 1 s of audio delayed by `2000 s`. `transcribeAudio` bills 34 minutes of daily quota for 1 second of audio (failing a guest's quota outright) and `piecesCues` clamps timestamps to `[0, 2001]` instead of `[0, 1]`.
   - **Confidence:** high

4. **src/lib/ingest/transcript.ts:77-94** (with src/lib/ingest/extract/index.ts:289-293 and src/lib/ingest/extract/markdown.ts:167-186) — **`sanitizeMarkdown` escaping `[` can strip all `startSeconds` from a transcript**
   - **What is wrong:** `finish()` runs `sanitizeMarkdown()` on transcripts before `timeMarks(markdown)`, which matches `/^\[((?:\d{1,2}:)?\d{1,3}:\d{2})\] /gm`. While captions/models cannot forge new line-start timestamps (line breaks are collapsed by `cueText` and `[m:ss] ` cannot be unwrapped), `sanitizeMarkdown` has two fallback paths that backslash-escape `[`: if any cue contains 4-level nested disallowed links, it exhausts `MAX_PASSES = 3` and escapes every `[` in the document; if a paragraph contains >256 unbalanced brackets, `escapeUnbalancedBrackets` escapes that paragraph's `[m:ss]`.
   - **Scenario:** A YouTube caption contains `[[[[hi](javascript:a)](javascript:b)](javascript:c)](javascript:d)` at `0:00`, followed by normal captions at `1:05` and `2:10`. `sanitizeMarkdown` outputs `\[0:00] ...`, `\[1:05] ...`, `\[2:10] ...`; `timeMarks()` returns `[]`, and every chunk is saved with `startSeconds: null`, breaking all time citations and YouTube `?t=` links.
   - **Confidence:** high

5. **src/lib/ingest/extract/youtube.ts:73-99** (and 217-237, 257-284) — **Unexpected player JSON without `playabilityStatus` and player `FetchRefused` errors produce wrong non-retryable failure messages**
   - **What is wrong:** Every field in `playerSchema` is `.optional()`, and a missing `playabilityStatus` defaults to `"OK"`. In addition, `player()` delegates to `fetchUrl(PLAYER_URL, ...)` without mapping `FetchRefused` to `YOUTUBE_MESSAGES.busy`.
   - **Scenario:** YouTube returns HTTP 200 with `{}` or an error envelope; `status` defaults to `"OK"`, `tracks` is empty, and the source fails permanently with "This video has no captions to read." instead of retryable `busy`. A redirect, an empty 200 body or HTTP 400/403 (an outdated `clientVersion`) surface generic webpage errors ("This address redirects somewhere invalid.", "The site answered with an error (HTTP 403).").
   - **Confidence:** high

6. **src/lib/ingest/extract/youtube.ts:274-283** — **`defaultCaptionTrackIndex` is indexed against the filtered `tracks` array instead of the original `captionTracks`**
   - **Scenario:** `captionTracks: [invalidUrlTrack, frTrack, esTrack]` with `defaultCaptionTrackIndex: 1` pointing to `frTrack`; filtering drops index 0, and `chooseTrack` picks `esTrack` (or `undefined` when the index was the last track).
   - **Confidence:** high

7. **src/lib/ingest/extract/youtube.ts:171-190** (and 288) — **Caption URL allowlist is not enforced across HTTP redirects**
   - **What is wrong:** `captionUrl()` restricts the initial track URL to `https://www.youtube.com/api/timedtext`, but the GET through `guardedFetch` follows up to 5 redirects to any public host/path. Internal SSRF is still blocked by the public-IP check, but the origin/path restriction is bypassed on any redirect hop.
   - **Scenario:** The track answers `302` to `https://consent.youtube.com/...` or any other public URL; the fetch follows it and downloads up to 10 MB before failing in `parseJson3`.
   - **Confidence:** medium

## Gemini's report (UI part)

No findings.
