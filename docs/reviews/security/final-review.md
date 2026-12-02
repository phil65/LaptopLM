# LaptopLM final security review (task 7.1, second pass): 431131f + pending changes up to 0ab6be9

Scope: the pending (uncommitted) code changes in `/home/phil65/dev/.laptoplm-worktrees/secreview2`
over 431131f. Threat model: the spec's Security section (anonymous, cheap guests; sources
and model output untrusted). Earlier findings (docs/reviews/2026-12-02-m7-security-*.md)
were not reported again; I checked the changed code against their fixes for regressions.

Method: the `security-review` skill ran from the session's own checkout (contexter), saw an
empty diff, and did not review this worktree. So I did the review by hand: `git diff` of every
modified `src/` file and the new untracked source files, read with the code they call (guarded
fetch, scope and budget, worker, file serving). I left out tests, e2e and the E2E site.

## Findings

**None at medium or high confidence.** I found no concrete, exploitable issue in the new code.

## Notes (not findings: excluded categories or bounded by existing controls)

1. **Audio retries cost money again** (`src/lib/ingest/extract/audio.ts`, `transcribeAudio`:
   `releaseMinutes` on any failure). A guest can upload a recording whose later piece fails
   (it hits the 180 s piece timeout, or the model refuses it). The daily minutes are then given
   back, but the earlier pieces' model calls were paid for, and a retry pays for them again.
   Only the budget bounds this: the per-user share and the guests' daily cap (LIMITS-1/2).
   It's a cost or resource matter, so not a finding. If wanted: release the minutes only for
   pieces that never reached the model, or cap transcription retries per source.
2. **Text and Markdown uploads** (`src/lib/sources/files.ts`, `uploadType`) now take text up
   to MAX_UPLOAD_MB (a fetched URL's text is capped at MAX_TEXT_BYTES, 10 MB). The sanitizing
   runs in the isolated child (INPUT-2/4 hold), and the embedding cost goes through the
   budget. It's resource and cost only.
3. **Quick lane** (`src/lib/jobs/queue.ts`, `src/worker/index.ts`): a URL counts as quick but
   may turn out to be a PDF or an hour of audio, which then holds the quick lane. That's
   availability only. The owners still take turns within the lane (`ownersLastClaim` comes
   first in the ORDER BY), so LIMITS-3 has not regressed.

## Checked and fine

- **Guarded fetch POST / noRedirects** (`src/lib/fetch/guarded.ts`): only YouTube's player
  call uses POST, with a server-made body. A POST or `noRedirects` request refuses every
  redirect, so no 307 forwards the body and no 303 becomes a GET elsewhere. Every hop still
  resolves the host, checks all its addresses and pins the connection to them (`pinnedLookup`).
- **E2E site transport**: loopback is allowed only for `site.e2e.test` at E2E_SITE_PORT, and
  only when that env is set. The schema refuses it under `APP_ENV=production`, and compose
  sets that. Env is trusted.
- **`precheckUrl` / `isLocalHost`**: these early checks only shape the UX. The real checks run
  again in guardedFetch.
- **Discover sources** (`src/lib/sources/discover.ts`, `discoverSourcesAction`): the action
  requires a session, and `requireNotebook` limits it to the caller's own notebooks (examples
  are 404). Rate, budget and the daily quota are taken before the search; the quota is given
  back only when the budget refused the call. A proposal is kept only when its page key matches
  a URL the search engine returned (annotations, not the model's text). It must then pass
  precheckUrl, have no local name, be at most 2048 characters, and be neither a duplicate nor
  already in the notebook. Titles and reasons have control characters removed, are cut to
  length and render as React text. The external link is http(s) only, with
  `noopener noreferrer`. Adding a result goes through `addUrlSources` and the guarded fetch
  like any URL. The query is control-char free and at most 300 characters. The notebook's
  titles go into the prompt inside a random boundary.
- **YouTube** (`src/lib/ingest/extract/youtube.ts`, `src/lib/youtube.ts`): the video ID is
  checked against `^[A-Za-z0-9_-]{11}$`. The user's URL is never fetched: the player URL is
  fixed. A caption track is fetched only when it is https, on `www.youtube.com`,
  `/api/timedtext`, with no port and no credentials, and without redirects. Both answers are
  parsed with zod and size caps. Cue text has control and bidi characters removed and its
  line breaks collapsed, so it can't fake a `[m:ss]` line start. The mock fetcher runs only
  under AI_MOCK, which is refused in production.
- **Audio** (`src/lib/ingest/extract/audio.ts`): ffprobe and ffmpeg get argument arrays (no
  shell), only server-made paths in a mkdtemp directory, and a demuxer forced by the sniffed
  type, so no playlist or concat input can be picked. Other settings: `-protocol_whitelist
  file`, `-nostdin`, first audio stream only, metadata dropped, and the worker's environment
  stripped (`processEnv`). The probe times out after 30 s and decoding after 180 s; the RSS
  poll kills a process over 512 MB. The length comes from the encoded bytes, capped at an hour.
  The segment list is parsed strictly (`part-NNN.mp3`). The mov demuxer's drefs are off by
  default. Minutes are counted to the job's owner (`job.ownerId` through captureScope) under
  the user lock, and the model call is metered. The audio's metered estimate counts by bytes.
- **Uploads** (`src/lib/sources/files.ts`): audio types are accepted by their sniffed bytes.
  Text counts only under a .txt/.md/.markdown name, and an HTML-sniffed .md is stored as
  `text/plain`. Files are still served `attachment` with `nosniff`, owner-only (examples to
  anyone), and never as HTML.
- **Citations with seconds/endPage**: they come from the DB (`chunk.start_seconds`,
  `end_page`), not from the model. `validSeconds` and the zod `int().nonnegative()` check them
  in stored outputs. The YouTube "watch at" link is built from the validated video ID with
  `URL.searchParams`. `asTarget` validates the custom event's detail.
- **Notes unticked / select all** (`setAllSourcesSelected` excluding notes, migration 0016's
  data-only UPDATE): the queries stay scoped to the caller's notebook.
  `saveAnswerAsNote`'s question lookup is scoped to the caller's notebook.
- **Exploration fixes** (titles, page ranges, data-table title, PLAIN_MATH, converted-text
  cleanup, MediaWiki noise removal before Readability): no new sinks. Nothing was added with
  dangerouslySetInnerHTML, innerHTML or eval.
- **Migrations 0014 to 0017**: additive columns with defaults, plus the one data-only UPDATE.
- **Tracing and OpenRouter embeddings**: nothing in the pending diff beyond `traced()` on
  `searchWeb` and `traceJob` in the two worker lanes. Content recording still follows
  `AI_TRACE_CONTENT` (observability.ts unchanged, `sendDefaultPii: false`). The embedding
  provider code isn't among the pending files.
- **No regressions** of the fixed AUTH, INPUT, LIMITS or OUTPUT findings seen in the changed
  code. That covers the guarded fetch (INPUT-6 style hop checks), the job owner (LIMITS-1),
  the fair claim (LIMITS-3), the storage cap that covers audio uploads (LIMITS-5), and
  Markdown rendering and links (OUTPUT-1/4).
