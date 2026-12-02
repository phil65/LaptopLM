# M7 security review: INPUT (untrusted input into the server and the worker)

Reviewer: Claude Opus 5.5 subagent, area INPUT. Code: worktree
`/home/phil65/dev/.laptoplm-worktrees/security` at `01b986b` (read only). Proofs ran
locally against the dev Postgres (`bun test` with its own throwaway database) and with
scripts under `scratchpad/security/input/` (listed per finding). Nothing touched
production.

## Summary

The perimeter holds up well. The guarded fetch, uploads and zip checks, storage keys,
the docler client's request side, ffmpeg, Marp escaping and the NUL/surrogate handling
are all sound. I checked Chromium's "no network" claim with its own net log, and it holds.

The weak spot is **CPU and memory work on untrusted input in a single-threaded process,
with no time bound**. Timers and job timeouts can't stop synchronous work. Four ways in,
three of them proved:

| ID | Severity | What |
| --- | --- | --- |
| INPUT-1 | high | One server action freezes the whole website (the app process) for ~2 min per call: `updateNote` runs `sanitizeMarkdown` (micromark, superquadratic on nested brackets) on 100 k user characters |
| INPUT-2 | high | A URL serving ~80 KB of text freezes the worker for 41 s, and a 1 MB one for hours. This is the same micromark blow-up, on the worker's only event loop: every user's jobs stall and no timeout fires |
| INPUT-3 | high | A 261 KB PDF (a Flate object stream holding `/PageLabels`) makes pdf.js (in process, for page labels) grow to ~3 GB in 10 s. Under a 2 GB cgroup (the worker's `mem_limit`) it is SIGKILLed. A crash loop, 3 attempts per source |
| INPUT-4 | medium | HTML inside the 100 k element / 500 depth limits still stalls Readability: 110 KB takes 20 s, 430 KB takes 65 s, a 10 MB page runs over 10 min. The earlier fix "deep or huge DOMs ... stall: fixed" (review 1.5 #3) doesn't hold |
| INPUT-5 | low | docler's answer is read whole and its Markdown is uncapped before sanitizing, chunking and embedding (no proof: needs a hostile docler output) |
| INPUT-6 | info | The seed's `download()` is an unguarded fetch that follows redirects and has no streaming cap (owner-run, fixed URLs) |
| INPUT-7 | info | Two network assumptions of the address policy to confirm on the server: no IPv6 global prefixes on the Docker networks, and nothing reachable on the host's public IP beyond Caddy |

Counts: critical 0, high 3, medium 1, low 1, info 2.

One fix for INPUT-2, 3 and 4 at once: run the worker's parsing of untrusted bytes
(`extract()`'s HTML conversion, `sanitizeMarkdown`, `readPageLabels`) in a subprocess
with a timeout and a memory limit, killed when it overruns. Each finding below also gives
a smaller, local fix.

---

## INPUT-1 (high): a note edit freezes the app for everyone

- **Where:** `src/lib/notes/queries.ts:430` (`text = current.kind === "manual" ? markdown : untrustedText(markdown)`),
  `:119` (`untrustedText` → `sanitizeMarkdown`), `src/lib/ingest/extract/markdown.ts:89-93,133-142`
  (`fromMarkdown` up to 4 times), reached from `updateNoteAction`
  (`src/app/actions/notes.ts:78`).
- **Scenario:** a guest needs one note that isn't `manual`. A saved chat answer will do
  (one question, a fraction of a cent of their budget), or a studio report. The UI only
  offers editing for manual notes (`note-view.tsx:106`). But the server action takes
  `markdown` for any kind, so a hand-made action call can send it. The guest calls
  `updateNoteAction` with up to `MAX_NOTE_LENGTH` (100,000) characters of deeply nested
  unmatched link brackets. `sanitizeMarkdown` parses that synchronously in the
  `next start` process, inside a transaction that holds the notebook's lock. Every page,
  API call and stream of every user waits. Calls queue up, and there is no rate limit on
  note edits.
- **Evidence:** `scratchpad/security/input/poc/note-redos.test.ts` (run with
  `bun test <path>` from the worktree). It creates a guest, a notebook and a finished
  studio note, then calls the real `updateNote`:
  `chars=99995 updateNote took 137.8 s; longest event-loop stall 137.8 s`
  (`poc/note-redos-100k.log`), and 40,001 characters took 6.7 s. Scaling, from
  `md-scale.ts` (one `fromMarkdown` call): 10 k chars 0.1 s, 20 k 0.3 s, 40 k 1.2 s,
  roughly quadratic. `sanitizeMarkdown`'s passes multiply that. A variant with 100 k `>`
  stalls for 10 s and then overflows the stack (`md-bench.ts`).
- **Fix (smallest):** in `updateNote`, refuse `markdown` for notes that aren't `manual`
  (a `NoteError`), which matches the UI. That removes the only path where user-sized
  input reaches micromark in the app. The remaining callers in the app process
  (`saveAnswerAsNote`, `finishStudioNote`, `reports.ts:finalText`) only ever see model
  output, which the token caps bound (2,048 and 4,096). The worst case there is about a
  second, and only through prompt injection. Keep it in mind for INPUT-2's guard.

## INPUT-2 (high): a text URL freezes the worker, and no timeout stops it

- **Where:** `src/lib/ingest/extract/index.ts:316-322` (a URL whose bytes sniff as `text`
  goes straight to `finish`), `:220` (`sanitizeMarkdown(text)`), and the cap
  `src/lib/fetch/guarded.ts:31` (`MAX_TEXT_BYTES` = 10 MB). The job timeout
  (`src/lib/jobs/worker.ts:252`, `AbortSignal.timeout`), the lease renewal and the
  reaper are all timers on the same event loop.
- **Scenario:** a guest adds a URL to a text file (a raw gist or paste works, so no
  server of their own is needed) that holds nested unmatched brackets. The worker fetches
  it within the guards, then sits in micromark: 80 KB takes about 40 s, 1 MB takes hours
  (quadratic or worse), 10 MB takes days. The worker runs one job at a time, so every
  user's ingestion, summaries, audio, video and the rest wait. The heartbeat file goes
  stale and Docker marks the container unhealthy, but nothing restarts it
  (`restart: unless-stopped` acts on exit only). After a restart, the reaper requeues the
  job (3 attempts). With 10 URLs per add, 10 sources per notebook and 3 notebooks per
  guest, a guest can repeat it for a long time. Uploaded PDFs whose text docling returns
  with such brackets take the same path.
- **Evidence:** `scratchpad/security/input/extract-text-url.ts` calls the real
  `extract({ kind: "url" })` through its fetch seam, with what the guarded fetch returns
  for a text body. On a quiet machine: `40001 bytes: 4.9 s`, `80001 bytes: 41.3 s`, and
  the event-loop stall equals the whole time (`extract-text-url.log`). Ordinary large
  text is fine: 10 MB of prose with links sanitizes in 10 to 18 s and isn't OOM-killed
  under a 2 GB cgroup (`md-mem.ts`).
- **Fix (smallest):** a linear pre-check in `sanitizeMarkdown`. In any block (text
  between blank lines) with more than a few thousand `[`, escape every `[`, `]` and `<`
  in that block without parsing it (the fallback that `MAX_PASSES` already uses). No real
  document has thousands of link openers in one paragraph. Better, and it covers
  INPUT-3 and 4 too: parse in a killable subprocess with a timeout.

## INPUT-3 (high): a small PDF makes pdf.js OOM-kill the worker

- **Where:** `src/lib/ingest/extract/index.ts:178` (every PDF, uploaded or fetched, is
  handed to `readPageLabels` alongside docler) and `src/lib/ingest/page-labels.ts:29-41`
  (`getDocumentProxy` runs pdf.js in the worker's own thread). Also `compose.yml`
  (worker `mem_limit: 2g`). The earlier fix (milestone M1 review #9) assumed "the
  5,000-page cap bounds that". It doesn't: the page count is checked, but the size of
  what pdf.js inflates to read `/PageLabels` isn't.
- **Scenario:** a guest uploads a PDF of about 260 KB (well under the 20 MB cap; the
  magic bytes are right). Its catalog points `/PageLabels` at an object inside a
  FlateDecode object stream that inflates to 256 MB of number-tree entries. pdf.js
  inflates and parses it synchronously. The worker stalls and its memory passes 2 GB, so
  the kernel kills it. Compose restarts it, the lease expires, the reaper requeues the
  job, and it dies again: 3 times per source, with every other job waiting meanwhile.
  docler is shared with the owner's other projects and gets the same file, though PDFium
  may never inflate that object.
- **Evidence:** the generator `scratchpad/security/input/gen/pdfbomb.py` (writes PDFs
  that inflate to 1 MB, 64 MB, 256 MB or 1 GB) and `labels-bench.ts` (the real
  `readPageLabels`). Results: 64 MB inflated takes 2.7 s and 0.76 GB maxrss. 256 MB
  inflated (a 261,466-byte file) shows `longest stall 10.4 s`, peak RSS 2.4 GB and
  maxrss 2.98 GB. The same run under `systemd-run --scope -p MemoryMax=2G
  -p MemorySwapMax=0` exits with 137 (SIGKILL). The 1.5 KB control PDF under the same
  limit exits 0 at 94 MB.
- **Fix (smallest):** read the labels in a child process with a timeout and an
  address-space limit (`prlimit --as`, or `Bun.spawn` of a small bun script, killed at
  `LABELS_TIMEOUT_MS`), and fall back to null as today. Or drop the pdf.js pass and get
  the labels from docler (the owner's own project; pypdfium2 can read them).

## INPUT-4 (medium): Readability stalls on pages inside the DOM limits

- **Where:** `src/lib/ingest/extract/url.ts:331-332` (`MAX_ELEMENTS` 100,000,
  `MAX_DEPTH` 500), `:358-362` (Readability `parse()`), and `:407-413`.
- **Scenario:** a page with ~480 nested `<div>`s around many short paragraphs stays
  under both limits. Readability's cost grows with depth × paragraphs. The worker is
  blocked as in INPUT-2, but linearly, so it ends: up to about half an hour per attempt
  at the 10 MB cap, 3 attempts per source. Review 1.5 measured depth alone (2,000 levels:
  9.7 s) and set the limits from that.
- **Evidence:** `scratchpad/security/input/deep-html.ts`: depth 480 with 1,000
  paragraphs (0.11 MB) runs Readability for 20.6 s; 4,000 paragraphs (0.43 MB) for 71.7 s
  (`htmlToMarkdown` as a whole: 65 s); depth 100 with 8,000 paragraphs (0.86 MB) for
  6.8 s. `html-bench.ts deepText` (~10 MB, 98 k paragraphs, depth 480) was still running
  when the timeout killed it at 600 s (maxrss 1.8 GB). A side note from the same bench:
  10 MB of tiny elements is refused only after linkedom has built all of them (4.3 s,
  1.36 GB). That survives a 2 GB cgroup, so it's low on its own.
- **Fix (smallest):** bound the product, not each factor. Refuse a page whose maximum
  depth exceeds ~60 (`checkSize` already computes the depths; real articles are about 30
  deep, per the code's own note) and lower `MAX_ELEMENTS` for deep pages. Or use the
  subprocess with a timeout from above. A cheap guard before linkedom: refuse decoded HTML
  with more than ~300 k `<`.

## INPUT-5 (low): docler's answer and the Markdown it yields are uncapped

- **Where:** `src/lib/ingest/extract/docler.ts:167` (`await response.json()`, no size
  cap) and `:91` (`failure()` reads a whole error body, then keeps 500 chars). After
  that, no length cap before `sanitizeMarkdown`, `chunk`, and `embed` (`ingest/job.ts:290-330`).
- **Scenario:** a PDF whose content streams inflate to a huge text gets docling to
  return hundreds of MB of Markdown. The worker (2 GB) parses the JSON, then copies the
  string several times (`normalizeText`, `sanitizeMarkdown`). The embedding cost is
  bounded by the budget, the memory isn't. Not proved: that would mean sending a bomb to
  docler (the local one is Contexter's dev stack), which I didn't do.
- **Fix:** read docler's body with a byte cap (stream it, or refuse a `Content-Length`
  above, say, 50 MB), and cap the Markdown (fail the source as "too large" above, say,
  5 M characters).

## INPUT-6 (info): the seed's downloads aren't guarded

- **Where:** `scripts/seed-examples.ts:45-61` (plain `fetch`, `redirect: "follow"`, only
  the declared `Content-Length` checked, then `arrayBuffer()`).
- **Scenario:** the URLs are the owner's (`definitions.ts`) and the owner runs it by
  hand in the worker's container. A compromised or misbehaving third-party site could
  redirect to `http://docler:9090/...` (a blind GET from inside) or stream an unbounded
  body. The `%PDF-` check and the upload path's sniffing limit what gets stored.
- **Fix (optional):** use `guardedFetch` (its PDF cap is `MAX_UPLOAD_MB`; the seed
  passes its own upload limits anyway).

## INPUT-7 (info): two network assumptions to confirm on the server

- `src/lib/fetch/address.ts:40-62` allows any global-unicast IPv6. If a Docker network
  the worker joins (`docler_default`, `rustrak_default`, the project's own) had IPv6 with
  a global prefix, a literal `http://[<container GUA>]/` would pass. Names are safe: a
  dual-stack name also returns its 172.x A record, and any blocked record refuses the
  host. Check: `docker network inspect laptoplm_default docler_default rustrak_default
  -f '{{.Name}} {{.EnableIPv6}}'`.
- The host's own public IP passes the check. Contexter's `docs/server.md` says only
  80/443 (Caddy) are public and Rustrak listens on 127.0.0.1 behind `tailscale serve`, so
  nothing internal is reachable that way. But a container port published on `0.0.0.0` is
  reachable through Docker's DNAT even if an interface-scoped firewall rule hides it from
  the internet. Check: `docker ps --format '{{.Names}} {{.Ports}}' | grep 0.0.0.0` on
  phil65.cloud.

---

## Checked and fine

- Guarded fetch: http(s) only; credentials refused; every hop resolved and all records
  checked (one blocked record refuses the host); the connection pinned through `lookup`
  (rebinding can't get in); at most 5 redirects, each checked; `agent: false` and
  node:http, so no proxy variables apply; SNI and certificate by name; one 15 s timeout
  over everything.
- Address policy: IPv4 special-purpose ranges incl. 0/8, CGNAT, 169.254/16 (metadata),
  192.0.0/24, 198.18/15, 240/4; IPv6 limited to 2000::/3 minus Teredo/ORCHID, 6to4 and
  documentation; IPv4-mapped checked as IPv4; zones refused; the URL parser normalizes
  `0x7f.1` and `2130706433` (all in the tests).
- Body caps: `Content-Length`, wire bytes and decoded bytes each capped; the type sniffed
  from the bytes picks the cap; gzip/deflate/br with backpressure, unknown encodings
  refused; a cut-off body is refused.
- No other server-side fetch of user URLs: `grep` finds only the client's own API calls,
  docler's configured URL and the guarded fetch. Images go to the AI SDK as bytes, and
  the chat body takes text only (`chat/answer.ts:101-122`), so the SDK never downloads a
  URL.
- `tracePropagationTargets: []` (`observability.ts:63`): no `sentry-trace`/`baggage`
  headers (with the DSN key) go to user-given sites.
- Uploads: same-origin and session checked before the body is read; Content-Length and
  streamed bytes capped (with multipart overhead); one part, field `file` only; idle and
  overall timeouts; temp file `wx`, 0600, its own directory, always removed; type by
  magic bytes from an allowlist; the upload route bypasses the proxy only for that exact
  path.
- ZIP/Office: strict parser (one EOCD, no ZIP64, no encryption, no overlap, local
  headers match, no duplicate names); every entry inflated and counted (100 MB each,
  200 MB total) with CRC check; only DOCX/PPTX pass.
- File names: display title only (NFC, bidi and invisible characters out, 200 code
  points); never a path. Storage keys are server UUIDs plus an extension, matched by a
  regex and checked again with `resolve` + `dirname`; `lstat` refuses symlinks; types
  come from the key's extension (never HTML); downloads are `attachment` + `nosniff`,
  with an extension added to match the sniffed type.
- docler client: sends the bytes under a neutral name (`source.pdf`), the converter and
  `images=none`; bearer token only to `DOCLER_URL`; 5 min timeout covers the body; the
  response shape is Zod-checked; error details stay in logs; title, author and date are
  cleaned (`cleanMeta`).
- HTML extraction: linkedom runs no scripts and loads nothing; images become escaped alt
  text; links pass through `safeLinkTarget` (http(s)/mailto, special characters
  percent-encoded); a trailing `!` is escaped; Turndown escapes `[`/`]` in text, so HTML
  can't produce INPUT-2's bracket pattern; the Chromium fallback for JS pages in the spec
  isn't built (`NEEDS_JAVASCRIPT`), so there is no browser on fetched pages.
- Metadata: bounded prefix before cleaning, control/bidi/zero-width characters out,
  dates and languages validated; page labels capped and cleaned.
- NUL and lone surrogates: Bun.sql turns a lone surrogate in a text parameter into U+FFFD
  (measured: `"a\ud800b"` stored as `a�b`); NUL in text and NUL or lone surrogates in
  jsonb are refused by Postgres (measured). Every writer handles that: text sources and
  notes strip NUL, `normalizeText`/`cleanText` run `toWellFormed` and drop controls,
  studio options use `instruction()`, model outputs for jsonb (topics, questions,
  quiz/flashcards/mind map/data table/infographic, chat parts) go through `cleanText` or
  `toWellFormed`, and job errors are cleaned in `queue.fail`.
- Zod on inputs: every server action parses `unknown` input; the JSON routes (chat,
  report, studio outputs) read bodies with a 16 KB or question-sized cap before
  `JSON.parse`; IDs are `z.uuid()`; job payloads are IDs only and Zod-checked by the
  worker (an invalid one fails without retry).
- ffmpeg (audio, video): arguments as arrays, no shell; formats forced (`-f wav`,
  `-f image2 -pattern_type none`), so ffmpeg never probes into playlists; inputs are our
  own TTS WAVs and PNGs, with size, part count and duration bounded; timeouts kill it.
- marp-cli + Chromium: no network, proved with Chromium's own net log
  (`scratchpad/security/input/marp-net.ts`). The control run without the wrapper resolved
  and fetched `https://example.com/…` (and Google's own hosts). With `OFFLINE_CHROMIUM`'s
  flags the same request ended in `ERR_PROXY_CONNECTION_FAILED`, with no DNS task and no
  TCP connect. A deck through `renderDeck` with images and CSS URLs on 127.0.0.1,
  localhost, the LAN IP and a name made no request (`marp-offline.ts`, but Chrome's local
  network access would block those anyway: the net log is the proof). Sandbox off in the
  container is acceptable given HTML off and all text escaped.
- Marp escaping: every ASCII punctuation character escaped, one line, notes guarded
  against YAML directives and `-->`, front matter values via JSON strings; `verifyMarp`
  checks Marp's own output. A fuzz of 3,000 random hostile decks (`marp-fuzz.ts`: HTML,
  links, images, directives, `url(`, `@import`, comments, NUL, surrogates, bidi) gave 0
  verify refusals and 0 elements or style URLs beyond the allowlist.
- Infographic image: base64 only (a URL or data URL throws), checked from the bytes
  (PNG/JPEG/WebP, ≤ 8 MB, ≤ 4096 px per side) before storing; served with the files
  policy and `nosniff`.
- Range requests on studio files: one range, 15-digit bounds, a 416 or the whole file
  otherwise.
- Gemini image transcription: bytes, not a URL; 90 s timeout; 8,192 output tokens;
  sanitized like the rest.

## Not in my area, noticed in passing

- GIF uploads are accepted (`UPLOAD_TYPES` in `sources/files.ts:42-50`) but can't be
  ingested: `isTranscribable` excludes GIF and docler has no converter for it, so the
  source always fails with "This type of content isn't supported." This is a functional
  bug, not a security one.
