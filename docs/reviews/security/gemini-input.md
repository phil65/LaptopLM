### 1. Remote OOM crash of `laptoplm-worker` via `<2 KB` PDF `/PageLabels` (High)

- **Location:** [src/lib/ingest/page-labels.ts:29-65](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/ingest/page-labels.ts#L29-L65), [src/lib/ingest/extract/index.ts:178](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/ingest/extract/index.ts#L178)
- **What is wrong:** `readPageLabels` parses every uploaded or URL-fetched PDF in-process inside `laptoplm-worker` (`mem_limit: 2g` in [compose.yml:127](file:///home/phil65/dev/.laptoplm-worktrees/security/compose.yml#L127)) via `unpdf`'s `getDocumentProxy` and `document.getPageLabels()`, started concurrently with `docler` before conversion finishes. Although `labelsOf` caps `document.numPages <= MAX_LABELLED_PAGES` (`5000`), `unpdf@2.2.3`'s bundled `pdf.js` (`node_modules/unpdf/dist/pdfjs.mjs`) expands `/PageLabels` with no upper bound on `/St` or `/P`:
  - `/S /R` and `/S /r` execute `"M".repeat(e / 1e3 | 0)` on the starting page number `/St`.
  - `/S /A` and `/S /a` execute `String.fromCharCode(...).repeat(Math.floor(e / 26) + 1)` on `/St`.
  - Any `/P` prefix string is concatenated onto every page label `0..numPages - 1`.
  - `normalizeLabel` ([src/lib/ingest/page-labels.ts:58-63](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/ingest/page-labels.ts#L58-L63)) then runs `Array.from(label.toWellFormed().replaceAll(...))` over the entire unbounded string before `.slice(0, MAX_LABEL)` (unlike `meta.ts`'s `boundedPrefix`).
  - Furthermore, `labelsWithin` ([src/lib/ingest/extract/index.ts:62-94](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/ingest/extract/index.ts#L62-L94)) cannot cancel or abort an in-flight `readPageLabels` call.
- **Concrete scenario:** An anonymous guest uploads (or adds a URL pointing to) a crafted `<2 KB` PDF with 200–5,000 shared-leaf pages and `/PageLabels << /Nums [ 0 << /S /A /St 260000000 >> ] >>` (or `/S /R /St 2000000000`, or a large `/P` prefix). Verified live against `readPageLabels`:
  - A **1,584-byte** PDF (200 pages, `/S /R /St 100000000`) allocates **195.4 MB RSS** in 473 ms.
  - An **80 KB** PDF (5,000 pages, 50 KB `/P` prefix) allocates **956.9 MB RSS** in 3.7 s.
  - Raising `/St` to `2000000000` with `/S /R` on 1,000+ pages (or `/S /A /St 2600000000` on 50+ pages) allocates multiple gigabytes inside `getPageLabels()`/`normalizeLabel()`, immediately OOM-killing `laptoplm-worker` (exit 137) before `docler` responds. When Docker restarts the worker, the expired-lease reaper requeues the same job up to `max_attempts`, crash-looping the single worker container and disrupting all users' jobs.
- **Fix:** Do not call `pdf.js`'s unbounded `document.getPageLabels()` directly on untrusted PDFs (either read `/PageLabels` directly with strict bounds — e.g. reject `/St > 100_000` and `/P` longer than `MAX_LABEL * 4` — or run label extraction in a short-lived, memory-capped subprocess that can be killed on timeout/abort). Also truncate with `boundedPrefix(label, MAX_LABEL * 4)` before `toWellFormed()`/`replaceAll()`/`Array.from()` in `normalizeLabel`.
- **Confidence:** high

---

### 2. Synchronous worker event-loop freeze via O(N²) `sanitizeMarkdown` parsing (High)

- **Location:** [src/lib/ingest/extract/markdown.ts:89-143](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/ingest/extract/markdown.ts#L89-L143), [src/lib/ingest/extract/index.ts:220](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/ingest/extract/index.ts#L220), [src/lib/ingest/extract/index.ts:316-322](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/ingest/extract/index.ts#L316-L322)
- **What is wrong:** `sanitizeMarkdown` calls `fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })` synchronously on the single-threaded worker event loop up to four times (`MAX_PASSES = 3` plus the verification pass on line 142) with no cap on input size or bracket/token density. Unlike `extractHtml` (`MAX_ELEMENTS`, `MAX_DEPTH`), any `text/plain` URL up to `MAX_TEXT_BYTES` (10 MB) and any `docler` Markdown output go directly into `sanitizeMarkdown`. CommonMark/micromark link bracket resolution is quadratic (`O(N²)`) on nested openers (`[` ... `](...)`), and large single-paragraph token streams similarly stall `fromMarkdown`.
- **Concrete scenario:** An anonymous guest adds a URL serving a **256 KB** `text/plain` body `"[".repeat(16000) + "a" + "](javascript:1)".repeat(16000)` (2.5% of the 10 MB text cap), or uploads a small DOCX/PDF containing that text. Verified live against `sanitizeMarkdown`:
  - `n = 1,000` (16 KB): **525 ms**
  - `n = 2,000` (32 KB): **2,645 ms** (~5× for 2× input)
  - `n = 4,000` (64 KB): **~8.5 s** (`fromMarkdown` single pass: 2.12 s × 4 passes)
  - `n = 16,000` (256 KB): **>2 minutes** blocking the event loop synchronously (1 MB blocks for >30 minutes).
  - Even a 2.1 MB HTML `<p>` (`hello *world* [x](y) ` repeated 100k times, escaped by Turndown) stalls `sanitizeMarkdown` for **>10 s**.
  - Because execution is synchronous on the worker's only event loop, `AbortSignal.timeout`, lease renewals, and the `/tmp/worker-heartbeat` touch (30 s Docker healthcheck in [compose.yml:114](file:///home/phil65/dev/.laptoplm-worktrees/security/compose.yml#L114)) cannot fire; the container goes unhealthy, the job's lease expires, and the reaper requeues the poison job across retries, starving all other users' jobs.
- **Fix:** Enforce a hard maximum Markdown size before `sanitizeMarkdown` (e.g. 1–2 MB, failing with `ExtractionError` above it), and pre-screen for pathological bracket/opener counts or nesting depth per paragraph (falling back directly to `text.replaceAll(OPENERS, "\\$&")` or failing with `ExtractionError` before invoking `fromMarkdown`).
- **Confidence:** high

---

### 3. Unbounded `docler` conversion response and Markdown amplification from compressed OOXML uploads (Medium)

- **Location:** [src/lib/ingest/extract/docler.ts:167](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/ingest/extract/docler.ts#L167), [src/lib/ingest/extract/docler.ts:180-196](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/ingest/extract/docler.ts#L180-L196), [src/lib/ingest/extract/index.ts:171-187](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/ingest/extract/index.ts#L171-L187), [src/lib/sniff.ts:38-39](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/sniff.ts#L38-L39)
- **What is wrong:** `sniffFile` allows OOXML ZIP archives unpacking up to `MAX_ZIP_UNCOMPRESSED = 200 MB` (`MAX_ZIP_ENTRY_UNCOMPRESSED = 100 MB`). In `docler.ts:167`, `body = await response.json()` buffers and parses the entire HTTP response from `docler` with no byte cap, and neither `docler.ts`, `extract/index.ts`, nor `ingest/job.ts` caps `document.content.length` or resulting chunk count. In addition, `guessPages(bytes.byteLength)` ([src/lib/ingest/extract/index.ts:126-128](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/ingest/extract/index.ts#L126-L128)) estimates conversion budget from the *compressed* upload size rather than uncompressed content.
- **Concrete scenario:** An anonymous guest uploads (or points a URL at) a **~202 KB** compressed DOCX whose `word/document.xml` inflates to 99 MB of text (verified live: `sniffFile` accepts a 202,170-byte DOCX unpacking to 198 MB in 240 ms). `metered` reserves only 5 guessed pages (`202 KB / 50 KB`), and `docler` (`markitdown`) converts the 99 MB XML into ~90+ MB of Markdown JSON. `response.json()` + `normalizeText` + `sanitizeMarkdown` + `chunk` (~30,000 chunks) spike `laptoplm-worker` (`mem_limit: 2g`) toward OOM before `embedDocuments` checks the budget, or store ~90 MB of `markdown` and tens of thousands of chunk rows per source in Postgres from a ~200 KB upload.
- **Fix:** Stream and cap the `docler` response body (e.g. 5–10 MB max) before `JSON.parse`, enforce a maximum extracted Markdown length and chunk count across all extraction paths in `extract/index.ts` / `ingest/job.ts`, and tighten `MAX_ZIP_ENTRY_UNCOMPRESSED` / `MAX_ZIP_UNCOMPRESSED` in `src/lib/sniff.ts` to match realistic document bounds (e.g. 32–50 MB).
- **Confidence:** high

---

### 4. Pre-`checkSize` memory spike in `linkedom` on 10 MB HTML responses (Medium)

- **Location:** [src/lib/ingest/extract/url.ts:338-351](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/ingest/extract/url.ts#L338-L351)
- **What is wrong:** `convert()` calls `parseHTML(html)` on the full fetched HTML body (up to `MAX_TEXT_BYTES = 10 MB`) *before* `checkSize(document)` checks `MAX_ELEMENTS = 100_000` and `MAX_DEPTH = 500`. `linkedom` materializes every tag into JS DOM objects up front, causing ~100–120× memory amplification over the raw HTML bytes before `checkSize` can reject the page.
- **Concrete scenario:** An anonymous guest adds a URL serving a **9.9 MB** HTML response `"<a>".repeat(3_300_000)` (valid under `MAX_TEXT_BYTES`). Verified live against `htmlToMarkdown`: `parseHTML` runs for **3.5 s** and allocates **1,172 MB RSS** (total process RSS **1,248 MB**) before `checkSize` throws `TOO_LARGE` (an 8 MB body `"<a>x".repeat(2_000_000)` similarly allocates **993 MB RSS** in 3.6 s). Inside the 2 GB `laptoplm-worker` container alongside Bun's baseline heap, the 10 MB raw buffer, and the decoded UTF-16 string, a single malicious URL can push the worker into OOM (exit 137) before `checkSize` executes.
- **Fix:** Pre-scan the HTML string before calling `parseHTML(html)` with a linear pass counting `<` tag openers (rejecting with `ExtractionError(TOO_LARGE)` if they exceed `MAX_ELEMENTS * 2` or a reasonable threshold, and optionally lowering `MAX_TEXT_BYTES` for HTML from 10 MB to e.g. 2–5 MB).
- **Confidence:** high

---

*Other audited areas in scope (`src/lib/fetch` SSRF/IP/DNS-pinning/zlib backpressure, `src/lib/sniff.ts` ZIP structure validation, `src/lib/sources` & `src/lib/storage` upload streaming/key validation/range serving, `src/lib/audio/join.ts` & `src/lib/video/encode.ts` ffmpeg/ffprobe argument and format forcing, and `src/lib/presentation/marp.ts` & `render.ts` Marp escaping/verification/offline Chromium wrapper/process reaping) held up against concrete exploit attempts.*
