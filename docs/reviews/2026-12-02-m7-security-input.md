# M7 security review, group INPUT: fixes (2026-12-02)

- What: the INPUT findings of the pre-launch security review (Opus:
  `security/input.md`; Gemini: `security/gemini-input.md`), the plain-text URL
  item of Gemini's limits audit (#2) and the GIF note. Commits `8cba765`,
  `d336dfb`, `0bae840`, `ceff4c8` on `01b986b`, and `bcfe777` after the review
  of the fixes (below).
- Theme: parsing untrusted documents ran synchronously in the worker's only
  thread, where no timeout, lease renewal or heartbeat can fire. The fix is one
  small runner, `src/lib/ingest/isolated.ts`: a parse runs in a Bun child
  process (`isolated-child.ts`), killed past its timeout, past 1 GB of resident
  memory (polled from `/proc` every 50 ms), or when the job is cancelled; the
  child raises its own `oom_score_adj`, so a container OOM picks it, not the
  worker. It runs Readability (30 s), the Markdown sanitizer (60 s) and pdf.js'
  page labels (30 s). A spawn costs 50 to 110 ms per parse. Cheap bounds sit in
  front of it, so that common hostile inputs give a usable result or a clear
  error rather than a kill.
- `prlimit --as` was tried first and dropped: Bun reserves about 1 GB of
  address space just loading the modules, and under the limit it fails at
  random points (its HTTP client thread can't start), long before its resident
  memory is high.
- Implementer and triage: Claude (Opus 5.5). Every fix has a test that failed
  before it (named per row).

## Findings and outcomes

| ID | Source | Severity | Finding | Outcome | Commit |
| --- | --- | --- | --- | --- | --- |
| INPUT-1 | Opus input | high | `updateNoteAction` sanitizes 100 k characters of user text for a non-manual note in the app's process: minutes of stall for every user | Fixed: `updateNote` refuses new text for notes that aren't hand-written (the UI never sends it); renaming stays. Test: a saved answer with hostile text is refused at once, its title still changes | `8cba765` |
| INPUT-2 | Opus input | high | A text URL with nested brackets freezes the worker for minutes to hours (micromark, superquadratic) | Fixed twice: (1) `sanitizeMarkdown` escapes, in one linear pass before each parse, each paragraph with over 256 open or 256 stray brackets (32 and 64 at first; raised after the review) (stray `]` alone turned out quadratic too: 8,000 take 0.8 s per pass, measured); (2) the worker sanitizes in the child, killed at 60 s / 1 GB. Tests: 10,000 nested pairs and 20,000 strays sanitize in under 2 s (before: ~20 s and 16 s), a table of 2,000 links is untouched; extract: 10 KB of nested `>` (over 1 GB in micromark within a second, found while testing) fails the source as "too large or too complex" while the test's timers keep ticking; a 200 ms timeout fails a slow one | `ceff4c8` |
| INPUT-3 | Opus input | high | A 261 KB PDF makes pdf.js (page labels, in process) grow to 3 GB: the worker is OOM-killed, three times per source | Fixed: the labels are read in the child (30 s, 1 GB) and stopped as soon as docler fails or the conversion is done; a killed child means no labels, the PDF still converts. docler can't read labels (checked: no `PageLabels` in docler), so pdf.js stays. Test: a 3 KB PDF whose labels take 400 MB, with the limit at 200 MB, converts without labels; the labels' signal is aborted when docler answers 503 | `ceff4c8` |
| INPUT-4 | Opus input | medium | Readability stalls for minutes on pages inside the DOM limits (depth 480 x 1,000 paragraphs: 20 s) | Fixed: Readability and Turndown run in the child (30 s, 1 GB); the depth limit stays at 500 (a lower one would refuse real pages; the timeout bounds the product). Test: that page fails as "too large" after a 1 s test timeout, timers ticking | `ceff4c8` |
| INPUT-5 | Opus input | low | docler's answer is read whole; the Markdown is uncapped before sanitizing, chunking, embedding | Fixed: the answer is read as a stream up to 32 MB (also a declared `Content-Length` above it is refused unread; error bodies are read up to 2 KB), and a source's text is capped at 3 M characters (NotebookLM's own limit is 500,000 words) on every path. Tests: a chunked and a declared answer over the cap fail as "too much text", one within it converts; a 3 M + 5 character text URL fails as too long | `ceff4c8` |
| INPUT-6 | Opus input | info | The seed's `download()` follows any redirect and reads the whole body before checking its size | Fixed: moved to `src/lib/examples/download.ts`; redirects followed by hand, https only (so never `http://docler:9090`), at most 5; the body counted while it streams. Not `guardedFetch`: its 15 s timeout, 20 MB cap and plain user agent would break the seed's EU PDFs. Tests: https redirects work, an http one isn't followed, an endless body stops at the cap, a redirect loop ends | `0bae840` |
| INPUT-7 | Opus input | info | Two network assumptions to confirm on the server (IPv6 on the Docker networks; ports published on 0.0.0.0) | Left to the coordinator (server checks, no code): `docker network inspect laptoplm_default docler_default rustrak_default -f '{{.Name}} {{.EnableIPv6}}'` (all should say false) and `docker ps --format '{{.Names}} {{.Ports}}' \| grep 0.0.0.0` on phil65.cloud (only Caddy's 80/443 expected) | - |
| G-input #1 | Gemini input | high | A < 2 KB PDF whose `/PageLabels` ask for huge Roman numerals or prefixes makes pdf.js allocate gigabytes (confirmed: 1.6 KB, 200 pages, 225 MB; 3.4 KB, 500 pages, 391 MB); `normalizeLabel` copies the whole label | Fixed with INPUT-3 (the same test PDF); `normalizeLabel` now cuts a label to 128 units before cleaning it (test: a 20 M character label in under 50 ms) | `ceff4c8` |
| G-input #2 | Gemini input | high | `sanitizeMarkdown` is quadratic on nested openers, on the worker's event loop | Fixed with INPUT-2 | `ceff4c8` |
| G-input #3 | Gemini input | medium | docler's answer uncapped; a 200 KB DOCX can unpack to 99 MB of text; pages guessed from the compressed size | Fixed with INPUT-5 (answer and text caps). Left open: the zip limits (200 MB, 100 MB per entry) and the page guess from the compressed size. The caps above bound the worker; docler's own memory is docler's limit, and the estimate only reserves, the settlement counts the pages converted (cost and quotas are the LIMITS group's) | `ceff4c8` |
| G-input #4 | Gemini input | medium | linkedom builds all of a 10 MB page's elements before `checkSize` counts them (1.2 GB) | Fixed: pages with more than 400,000 `<` are refused before linkedom (test: 800,000 tags refused in under 300 ms), and the parse runs in the child with its memory limit anyway | `ceff4c8` |
| G-limits #2 | Gemini limits | high | A 1.8 MB plain-text URL takes 2.4 GB in the sanitizer and OOM-kills the worker; no extracted-text or chunk cap | Fixed: the sanitizer runs in the child (1 GB, killed; the source fails); that input is a single paragraph of 100,000 links, which the bracket guard doesn't escape (they're balanced), so the child is what bounds it. The 3 M character cap bounds a source's chunks (about 1,100); no separate chunk cap. The 10 MB fetch cap for text stays (the text cap applies after decoding) | `ceff4c8` |
| GIF | Opus input (in passing) | functional | GIF uploads are accepted but always fail | Fixed: refused at upload (415, "Upload a PDF, ... or an image (PNG, JPEG, WebP)"), left out of the picker and the hints, as the spec's allowlist says. A URL that serves a GIF still fails as "This type of content isn't supported." Tests: upload and pre-check | `d336dfb` |

What stays in the app's process: `sanitizeMarkdown` on model output (saved
answers, reports, the notebook summary), bounded by the models' output caps
(2,048 and 4,096 tokens). The bracket guard covers the common slow input
there; deep `>` nesting (about 1 s at 16 k characters, then a stack overflow
that fails that one note) would need prompt injection and stays as it is.

Overlaps with other groups: LIMITS (fair scheduling, the docler timeout's
cost, storage quotas) touches the same area (`ingest/extract/docler.ts`,
`sources/files.ts`); nothing here changes costs, quotas or the queue.

No server or Caddy change is needed for these fixes.

## Checks

On the final state (`bcfe777`): `bun lint`, `bun fmt --check`, `bun check`:
clean. `bun test`: 1,907 pass, 0 fail. `bun run build`: passes.
`bun e2e --workers=2`: 53 passed, on `ceff4c8` and again on `bcfe777`.
The E2E suite ingests its sources through the worker, so the child processes
ran there too.

## Gemini review of the fixes

Gemini 4 Neon (high), range `01b986b..ceff4c8` with the repository. Focus:
whether each fix closes its finding, bypasses of the guards, regressions for
normal users. Triage by Claude; each claim measured.

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | The bracket guard can be bypassed: brackets in code spans, autolinks or link targets count as matched where micromark ignores them, and taking images apart in pass 1 exposes nested brackets for the next pass | Partly fixed: the guard now runs before every pass and before the final check (`bcfe777`). The counting gap is real and stays: measured after the fix, the code-span variant takes 4.5 s at 44 KB, the image variant 4.5 s at 92 KB (its first parse already is quadratic). Modelling code spans, autolinks and destinations would be a Markdown parser of its own; the guard's comment now says it is a heuristic. The bound in the worker is the child (60 s once, the source fails, nothing else waits); in the app's process only model output is sanitized, at most a few thousand tokens: at that size the variants take 0.6 s (code spans, 16 KB) and 0.2 s (autolinks), and they need prompt injection |
| 2 | The guard escapes legitimate Markdown: a 35-row table of half-open intervals `[0, 10)`, code with `x[0]`, a CRLF document as one block | Fixed: the limits are 256 open and 256 stray brackets per paragraph (still trivial for micromark), and paragraphs also split at CRLF blank lines. Tests: a 60-row interval table with code and links is unchanged; a CRLF paragraph keeps its link. A paragraph with more than 256 open intervals is still escaped (its text stays, its links become text): accepted |
| 3 | `detailOf` reads nothing of an error body whose `Content-Length` is over 2,000 bytes, so a long 400 about a password reads as "damaged" | Fixed: the detail is read as a prefix whatever the declared length; only the answer itself is refused by its declared length. Test: a 5 KB 400 with "password" gives the password message |
| 4 | `runIsolated` throws synchronously on an already aborted signal | Fixed: it returns a rejected promise (test) |
| 5 | The seed's download doesn't cancel bodies it doesn't read (redirects, errors, too large) | Fixed: cancelled (test with a redirect's and an error's body) |

Gemini's report as it came:

### 1. `escapeUnbalancedBrackets` is bypassable to keep `sanitizeMarkdown` quadratic (`O(N²)`) (Medium)

- **Location:** [src/lib/ingest/extract/markdown.ts:145-181](file:///home/phil65/dev/.laptoplm-worktrees/fix-input/src/lib/ingest/extract/markdown.ts#L145-L181)
- **What is wrong:** The bracket pre-guard can be bypassed in two independent ways so hostile paragraphs still hit micromark's quadratic link-resolution path:
  1. `unbalanced()` ([markdown.ts:145-160](file:///home/phil65/dev/.laptoplm-worktrees/fix-input/src/lib/ingest/extract/markdown.ts#L145-L160)) counts raw `[` and `]` without accounting for inline code spans (`` `...` ``) or autolinks (`<...>`), which take precedence over link brackets in CommonMark. Putting `]` inside a code span or autolink decrements `open` (keeping `open <= 1` and `stray === 0`), while `micromark` ignores the bracket inside the code span/autolink and leaves every outer `[` unclosed on its delimiter stack. Pairing closing brackets with `` `[`] `` similarly keeps `stray === 0`.
  2. `escapeUnbalancedBrackets()` only runs once *before* the `MAX_PASSES` loop ([markdown.ts:174](file:///home/phil65/dev/.laptoplm-worktrees/fix-input/src/lib/ingest/extract/markdown.ts#L174)), never between passes. If brackets are balanced only by `]` / `[` inside stripped image URLs, pass 1 (`sanitizeOnce`) removes the images and exposes raw nested brackets that passes 2–4 then parse quadratically.
- **Concrete scenario (verified live):**
  - `"[`]`".repeat(2000) + "a" + "`[`](javascript:x)".repeat(2000)` (44 KB): `escapeUnbalancedBrackets` leaves the input untouched (`escaped: false`), and `sanitizeMarkdown` takes **4,841 ms** (scaling ~4.2× per 2×: 358 ms at `n=500`, 1,159 ms at `n=1000`, 4,841 ms at `n=2000`). The autolink variant (`"[<http://a/]>".repeat(2000) + "a" + "<http://a/[>](javascript:x)".repeat(2000)`, 80 KB) takes **5,944 ms**.
  - `"[![](http://x/])".repeat(2000) + "a" + "![](http://x/[)](javascript:x)".repeat(2000)` (92 KB): `escapeUnbalancedBrackets` leaves it untouched (`open <= 2, stray === 0`), pass 1 strips the images to produce `"[".repeat(2000) + "a" + "](javascript:x)".repeat(2000)`, and passes 2–4 take **3,371 ms** (174 ms → 595 ms → 3,371 ms).
  - In the worker, `isolatedMarkdown` prevents an indefinite hang, but a ~50–100 KB hostile text URL/document still burns the full 60 s (`MARKDOWN_TIMEOUT_MS`) of CPU per source instead of escaping linearly; in `laptoplm-app` (where `sanitizeMarkdown` still runs in-process in `saveAnswerAsNote`, `finishStudioNote`, and `reports.ts`), a prompt-injected model output still stalls the app event loop quadratically.
- **Confidence:** high

---

### 2. `escapeUnbalancedBrackets` corrupts legitimate Markdown tables, code blocks, inline code, and CRLF documents (Medium)

- **Location:** [src/lib/ingest/extract/markdown.ts:140-168](file:///home/phil65/dev/.laptoplm-worktrees/fix-input/src/lib/ingest/extract/markdown.ts#L140-L168)
- **What is wrong:**
  - `escapeUnbalancedBrackets` splits only on `/(\n[ \t]*\n)/` without recognizing fenced/indented code blocks, code spans, or Markdown tables/tight lists (which have no blank lines between rows/items, so an entire table or code block is scanned as one block).
  - When `open > 32` or `stray > 64` triggers anywhere in a block, `block.replaceAll(/[\\[\]<]/g, "\\$&")` escapes every `\`, `[`, `]`, and `<` across the whole block—breaking all legitimate links in the block and inserting literal backslashes inside code spans and fenced code blocks (where CommonMark does not treat `\` as an escape).
  - `BLANK_LINE = /(\n[ \t]*\n)/` does not match `\r\n\r\n`. Direct callers of `sanitizeMarkdown` that do not run `normalizeText` first ([src/lib/notes/queries.ts:120](file:///home/phil65/dev/.laptoplm-worktrees/fix-input/src/lib/notes/queries.ts#L120), [src/lib/studio/reports.ts:515](file:///home/phil65/dev/.laptoplm-worktrees/fix-input/src/lib/studio/reports.ts#L515)) treat an entire CRLF document as one block, so any 33 unclosed `[` or 65 stray `]` anywhere in the document escapes every link across the whole document.
- **Concrete scenario (verified live):**
  - A 35-row Markdown table from a scientific/financial PDF or page with half-open intervals `[0, 10)`, inline code `` `x[0]` ``, and links `[ref](https://example.org/0)`: `sanitizeMarkdown` rewrites every row to `| \[0, 10) | `x\[0\]` | \[ref\](https://example.org/0) |`, breaking all 35 links and rendering literal backslashes inside every code span.
  - A fenced code block containing 35 lines with `[i, i+1)` and `x = arr[0]` is rewritten to `x = arr\[0\]`, corrupting the rendered code.
  - `sanitizeMarkdown("[ok](https://example.org/)\r\n\r\n" + "[".repeat(33))` escapes the unrelated first paragraph into `\[ok\](https://example.org/)`.
- **Confidence:** high

---

### 3. `readUpTo` drops the entire error body in `detailOf` when `Content-Length > 2000`, breaking password-protected PDF detection and error logs (Low–Medium)

- **Location:** [src/lib/ingest/extract/docler.ts:96-106](file:///home/phil65/dev/.laptoplm-worktrees/fix-input/src/lib/ingest/extract/docler.ts#L96-L106), [src/lib/ingest/extract/docler.ts:125-158](file:///home/phil65/dev/.laptoplm-worktrees/fix-input/src/lib/ingest/extract/docler.ts#L125-L158)
- **What is wrong:** `readUpTo(response, max)` immediately cancels the body and returns `{ text: "", complete: false }` whenever `Content-Length > max`. That fast-reject is right for `convert()` (rejecting an oversized 200 JSON body without decoding it), but `detailOf(response)` calls `readUpTo(response, MAX_LOGGED_DETAIL * 4)` (`2000` bytes) expecting the first 500 characters of an error response. Any non-2xx response with `Content-Length > 2000` returns `""` instead of its prefix—inconsistent with a chunked response of the exact same body, where the streaming loop returns the first 2,000 bytes. (Conversely, on a streaming 200 overflow at [docler.ts:117-118](file:///home/phil65/dev/.laptoplm-worktrees/fix-input/src/lib/ingest/extract/docler.ts#L117-L118), `readUpTo` still allocates `Buffer.concat` + UTF-8 decode of up to 32 MB only for `convert()` to immediately discard `answer.text`.)
- **Concrete scenario:** `docler` returns HTTP 400 with `Content-Length: 2500` and a verbose error/traceback JSON starting with `{"detail":"PDF is password-protected ..."}`. `detailOf(response)` returns `""` because `2500 > 2000`; `failure()` ([docler.ts:154](file:///home/phil65/dev/.laptoplm-worktrees/fix-input/src/lib/ingest/extract/docler.ts#L154)) misses `/password/i.test(detail)` and reports `MESSAGES.damaged` ("This document couldn't be converted. It may be damaged.") instead of `MESSAGES.protected` ("This PDF is password-protected."), and logs an empty detail string.
- **Confidence:** high

---

### 4. `runIsolated` throws synchronously instead of returning a rejected Promise on an already-aborted `signal` (Low)

- **Location:** [src/lib/ingest/isolated.ts:78-85](file:///home/phil65/dev/.laptoplm-worktrees/fix-input/src/lib/ingest/isolated.ts#L78-L85)
- **What is wrong:** `runIsolated` is not `async` and calls `signal?.throwIfAborted()` before `return new Promise(...)`. Its doc comment states that cancellation rejects the returned promise with `signal.reason`, and the `async` wrappers (`isolatedHtml`, `isolatedMarkdown`, `isolatedPageLabels`) only happen to mask this because `async` converts synchronous throws into rejections. Any direct caller of `runIsolated(...).catch(...)` gets an uncaught synchronous throw before `.catch()` runs.
- **Concrete scenario (verified live):** `runIsolated("echo", {}, bytes, { timeoutMs: 5000, signal: AbortSignal.abort(new Error("cancelled")) }).catch(...)` throws synchronously instead of calling the `.catch` handler.
- **Confidence:** high

---

### 5. `download` does not cancel unread response bodies on redirects, HTTP errors, or `Content-Length` refusals (Low)

- **Location:** [src/lib/examples/download.ts:42-49](file:///home/phil65/dev/.laptoplm-worktrees/fix-input/src/lib/examples/download.ts#L42-L49)
- **What is wrong:** When following a redirect (lines 42–45), rejecting a non-2xx status (line 47), or rejecting a `Content-Length` above `maxBytes` (line 49), `response.body` is neither consumed nor cancelled (`await response.body?.cancel()`).
- **Concrete scenario:** A site answers with a 302 redirect (or 403/500 error, or `Content-Length > maxBytes`) that includes a response body; the open body stream and underlying connection stay held until GC or the 120 s timeout instead of being released immediately.
- **Confidence:** high

---

*Checked and found solid:* `isolated.ts` / `isolated-child.ts` timeout, RSS polling, `SIGKILL`, `oom_score_adj`, stdout cap, env allowlist, error mapping, and exit-before-settle behavior; `sanitizeMarkdown`'s escaping cannot introduce an unsanitized link/image (sanitization runs after `escapeUnbalancedBrackets` and the final `OPENERS` fallback escapes all `\`, `[`, `<`); the `MAX_TAGS` pre-check before `linkedom`; the 3M char cap; page-label cancellation on docler failure and `normalizeLabel`'s `boundedPrefix`; `updateNote`'s non-manual refusal; and the GIF upload refusal across server and client.
