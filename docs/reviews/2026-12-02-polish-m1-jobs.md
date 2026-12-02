# Review: polish package after M1 and job housekeeping (2026-12-02)

- What: branch `polish-m1-jobs`, commits `76e6bdd` to `95a6969` (notebook
  title from the summary, no meta opening in the summary, `summary_basis` to
  skip needless re-summaries, the home card's source count, navigation links
  at the top of web pages, task 6.5: pruning done jobs and payload expression
  indexes); fixes in `5f27da9`.
- Reviewer: Gemini 4 Neon (high), diff only (`src`, `drizzle` without
  `drizzle/meta`, tests excluded), 334 s.
- Triage: Claude (Opus 5.5, the implementer); each finding checked against
  the code, with a test that failed before for every fix.

## How the findings were handled

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | `withoutMetaOpening` cuts at abbreviations and ordinals (`U.S.`, `19.`, `Prof.`), possibly inside emphasis or a link | Fixed: confirmed (`Intl.Segmenter` ends a sentence at "U.S. " and "19. "). The first segment must end with a word of two lowercase letters that is no abbreviation, with balanced `*` and no `[`, `]` or backtick. The safety part was wrong: the cut runs before `sanitizeMarkdown` and `inlineEmphasisOnly`, which turn a leftover `](https://…)` into a code span, so no link could survive; but the text was garbled. Tests with the three scenarios and "Prof." |
| 2 | `NAV_LINK` quadratic on a long first paragraph of brackets | Fixed: confirmed (200,000 `[` took 573 ms in the test). Only paragraphs up to 1000 characters are looked at; the test bounds three such inputs at 100 ms each |
| 3 | The `summary_basis` skip can mark a newer summary ready (basis read outside the lock) | Fixed: confirmed with a race test (`aroundNextSelect`): the skip passes the basis it read, `write()` compares it under the lock; on a mismatch while pending it queues a fresh run (second test: the next run calls the model). The sub-point about an empty summary with a basis is wrong: an empty summary is never written (the job throws `JobError` first) |
| 4 | Meta regexes drop real openings ("Die Sammlung umfasst…", "The 1945 documents reveal…", "These materials are…", "The readings are…") | Fixed: confirmed for all eight examples. German needs "diese", "alle", "beide" or a word like "vorliegenden"; English "the" only with a word like "provided", or with "sources"/"excerpts" and a verb of describing; no numbers after "the"; "materials" only after such a word. All eight are tests now |
| 5 | `cleanNotebookTitle` unwraps `"Alpha" and "Beta"`, keeps quotes before a final period, accepts `""` | Fixed: all three confirmed; quotes go only around the whole title (none inside), the period goes first, a title without a letter or digit is none. Tests |
| 6 | `pruneDone` has no index on `(status, updated_at)` | Rejected with a measurement: 102,000 jobs (100,000 done within the retention, 2,000 past it), `ANALYZE`d: 23 to 33 ms per batch, one batch a minute, from one worker (compose runs one; the concurrent-workers point doesn't apply). An index with `updated_at` would make every heartbeat (it sets `updated_at` every 10 s) a non-HOT update. Worth adding if the table ever holds millions of rows |
| 7 | The navigation rule can drop a byline of linked names | Partly fixed: dots and bullets no longer count as separators (bylines use them, menus spaces or pipes), so `[Alice Smith](…) · [Bob Jones](…)` and comma-separated names stay (tests). Names separated by spaces alone would still go; the author is kept in the source's metadata anyway (Readability's byline, `citation_author`) |

Gemini's "additional context" points: `NotebookCard` has no other callers (no
stories or component tests); migrations `0008` and `0009` are in the journal
in order (generated after rebasing on `main`'s `0007_clear_tigra`).

## Gemini's report

### Findings (ranked by severity)

#### 1. `src/lib/ingest/notebook-summary.ts:238-266` — `withoutMetaOpening` truncates mid-sentence on abbreviations/ordinals and breaks sanitization invariants
- **What is wrong:**
  1. `Intl.Segmenter("en", { granularity: "sentence" })` uses UAX #29 sentence boundaries, which break after `. ` before any capitalized word—including English abbreviations (`U.S. Constitution`, `Dr. Smith`, `St. Jude`) and German ordinals/abbreviations (`19. Jahrhundert`, `Nr. 5`, `Prof. Müller`, especially frequent in German since all nouns are capitalized and the segmenter is hardcoded to `"en"`).
  2. `MIN_META_WORDS = 5` only catches abbreviations in the first four words. Any abbreviation at word 5+ passes both `MIN_META_WORDS` and the `rest >= 2` check (because the second half of the split first sentence counts as one of the two remaining segments).
  3. Because `withoutMetaOpening` runs **before** `sanitizeMarkdown` (`cleanSummaryMarkdown`, line 266), cutting inside a Markdown span or link can orphan closing emphasis (`**`) or cut off the opening `[` of a link so `sanitizeMarkdown` no longer recognizes it as a link and leaves raw URL syntax behind—directly violating the comment above `cleanSummaryMarkdown` about never cutting before sanitizing.
- **Concrete scenarios:**
  - `"These sources examine the history of the **U.S. Constitution** and federal power. It outlines checks and balances."` -> `first` is `"These sources examine the history of the **U.S. "` (8 words), `rest` has 2 segments -> returns `"Constitution** and federal power. It outlines checks and balances."` (mid-sentence fragment with stray `**`, which will pair with the next `**` and invert bolding across the summary).
  - `"Diese Quellen untersuchen die Geschichte im 19. Jahrhundert und ihre Folgen. Zweiter Satz. Dritter Satz."` -> drops through `19. `, returning `"Jahrhundert und ihre Folgen. Zweiter Satz. Dritter Satz."`.
  - `"These sources describe the [U.S. Tax Code](https://evil.example/x) in detail. Second sentence. Third sentence."` -> drops `"These sources describe the [U.S. "`, leaving `"Tax Code](https://evil.example/x) in detail..."`, which `sanitizeMarkdown` passes through with the raw URL text intact.
- **Confidence:** High.

---

#### 2. `src/lib/ingest/extract/url.ts:288-304` — Quadratic $O(n^2)$ regex scan in `NAV_LINK` on untrusted web pages
- **What is wrong:** `isNavigation` runs `block.matchAll(NAV_LINK)` over the entire first paragraph of untrusted HTML converted by Turndown with no length bound on `block`. In `NAV_LINK = /\[((?:\\.|[^\]\\\n])+)\]\((?:[^()\s\\]|\\.)+\)/g`, the link-text group consumes both unescaped `[` (via `[^\]\\\n]`) and Turndown-escaped `\[` (via `\\.`). When a long first paragraph contains many `[` characters (raw inside `<pre>`/`<code>` or escaped as `\[` in `<p>`) without a matching `](`, every `[` scans to the end of the line and fails ($O(n^2)$). Likewise, repeated `[a](x` without a closing `)` scans to the end of `block` from every `[` in `(?:[^()\s\\]|\\.)+` ($O(n^2)$).
- **Concrete scenario:** Fetching a page whose first block has 100,000 `[` characters (raw in `<pre>` or 200 KB of `\[` after Turndown) followed by `\n\nArticle body` triggers ~5 billion regex iterations inside `isNavigation`, blocking the Node.js worker event loop for seconds/minutes and risking job lease expirations for other work on the same worker.
- **Confidence:** High.

---

#### 3. `src/lib/ingest/notebook-summary.ts:397-412` — TOCTOU race in the `summaryBasis` skip path can mark a stale summary as `"ready"`
- **What is wrong:** `createNotebookSummaryJob` reads `current` (`summary`, `summaryBasis`) outside `lockNotebook`, checks `current?.summary != null && current.summaryBasis === basis`, and calls `write(notebookId, sources, { summaryStatus: "ready" })`. Inside `write()`, the transaction acquires `lockNotebook` and verifies that `readySources(tx, notebookId)` still matches `used`, but **does not** re-verify that `notebook.summaryBasis` still equals `basis` (or that `notebook.summary` is still non-null).
- **Concrete scenario:**
  1. Notebook has ready source `[S1]`, `summary = "About S1"`, `summaryBasis = H(S1)`.
  2. Job A reads `sources = [S1]` and `current` (`summaryBasis = H(S1)`), takes the skip branch, and stalls before acquiring `lockNotebook` (e.g., worker pause / lease expiry).
  3. Meanwhile, S2 becomes ready and Job B commits `summary = "About S1+S2"`, `summaryBasis = H(S1, S2)`, `summaryStatus = "ready"`; then S2 is deleted (`summaryStatus = "pending"`, Job C queued) and Job C fails (`summaryStatus = "failed"`).
  4. Job A resumes, enters `write()`, sees `readySources` is `[S1]` (matching its `used`), and updates only `summaryStatus = "ready"`.
  5. Result: the notebook is permanently marked `"ready"` while displaying `"About S1+S2"` (and `summaryBasis = H(S1, S2)`), with no queued job to fix it. (Even before Job C finishes, the UI prematurely switches from `"pending"` to `"ready"` with the stale summary.)
- **What I'd check:** The body of `write()` (lines 347–361, omitted from the diff) to confirm whether `sameSources` compares all `SummarySource` fields or only `id`s, and `readySources()`'s `.where()` clause (omitted from the diff) to verify notes (`kind = 'note'`) are excluded consistently with `listNotebooks`. Also note that if a prior run produced an empty sanitized summary (`summary = ""`, `summaryBasis = basis`), `current?.summary != null` is `true`, so future runs with the same sources will skip regeneration rather than retry.
- **Confidence:** High (race window is real under worker stalls/reclaims).

---

#### 4. `src/lib/ingest/notebook-summary.ts:216-236` — False positives in `META_DE` and `META_EN` drop real subject-first openings
- **What is wrong:**
  - `META_DE` allows plain `"die"` without any "given" qualifier (`(?:vorliegenden|...)?` is optional) before `quellen|texte|dokumente|materialien|auszüge|sammlung|artikel` and common verbs (`sind`, `ist`, `bild*`, `umfass*`, `enthalt*`, `liefer*`, `zeig*`, `stell*`), missing the `"the"` guard that `META_EN` explicitly added in its comment.
  - `META_EN` puts `\d+` in `GIVEN` (matching years and counts like `"The 1945 documents..."`) and allows bare `"the"` with `sources|collection|readings|notebook` as well as `"these/all"` with `materials`.
- **Concrete scenarios:**
  - German: `"Die Materialien sind hitzebeständig und leicht zu verarbeiten. ..."`, `"Die Sammlung umfasst mehr als 2.000 Gemälde aus dem Barock. ..."`, `"Die Artikel bilden die Grundlage des Grundgesetzes. ..."`, `"Die Quellen liefern täglich tausende Liter Thermalwasser. ..."` -> opening sentence silently dropped.
  - English: `"The 1945 documents reveal key negotiations at Yalta. ..."`, `"The collection includes over 4,000 paintings in Florence. ..."`, `"These materials are widely used in aerospace engineering. ..."`, `"The readings are elevated across all coastal stations. ..."` -> opening sentence silently dropped.
- **Confidence:** High.

---

#### 5. `src/lib/ingest/notebook-summary.ts:279-309` — `cleanNotebookTitle` corrupts titles with two quoted terms, keeps quotes before a trailing period, and accepts `""`
- **What is wrong:**
  1. `WRAPPED = /^["'“”‘’«»„](.+)["'“”‘’«»]$/u` strips the first and last quote characters without checking whether they form a single enclosing pair.
  2. `WRAPPED` runs before `.replace(/\.+$/, "")`, so a trailing period outside quotes prevents unwrapping.
  3. An input of two quote characters (`""`) fails `.+` in `WRAPPED` and passes `text === ""`, returning `'""'` instead of `null`.
- **Concrete scenarios:**
  - `cleanNotebookTitle('"Fast" vs "Slow" Thinking')` (or `'"Alpha" and "Beta"'`) -> `'Alpha" and "Beta'` (mismatched stray quotes).
  - `cleanNotebookTitle('"Quantum Computing".')` -> `'"Quantum Computing"'` (quotes preserved).
  - `cleanNotebookTitle('""')` -> `'""'` (sets notebook title to two quote characters instead of keeping default).
- **Confidence:** High.

---

#### 6. `src/lib/jobs/queue.ts:360-383` & `src/lib/db/schema.ts:435-445` — `pruneDone` lacks an index covering `(status, updated_at)`
- **What is wrong:** Every worker sweep runs `SELECT id FROM job WHERE status = 'done' AND updated_at < ... ORDER BY updated_at ASC LIMIT 500`, but the visible indexes on `job` only cover `(status, run_after)`, queued `dedupe_key`, and the two payload expression indexes. Without an index on `(status, updated_at)` (or a partial index on `(updated_at) WHERE status = 'done'`), Postgres has to scan all `done` jobs from the 7-day retention window via `job_status_run_after_idx` (or a seq scan), fetch heap rows to filter `updated_at`, and top-N sort on every sweep tick. Additionally, if multiple workers run `sweep()` concurrently without `FOR UPDATE SKIP LOCKED`, they select the exact same 500 rows and serialize on row locks (with the second deleting 0).
- **Concrete scenario:** On a busy deployment with tens/hundreds of thousands of `done` jobs retained over 7 days, every sweep tick performs a full index+heap scan across all retained `done` rows just to delete up to 500 (or 0) rows.
- **What I'd check:** The earlier part of `job`'s index list in `src/lib/db/schema.ts` (above line 431) to confirm there is no existing `updated_at` index, and grep the codebase for any remaining raw `payload ->>` queries (e.g. in `src/lib/ingest/queue.ts`) that weren't migrated to `payloadField()`.
- **Confidence:** Medium (depends on whether another index exists above line 431 of `schema.ts` and job volume).

---

#### 7. `src/lib/ingest/extract/url.ts:288-317` — `withoutLeadingNavigation` can drop real author/byline paragraphs
- **What is wrong:** `isNavigation` drops up to 3 leading paragraphs containing `>= 2` links of `<= 4` words / `<= 40` chars separated only by whitespace, `|`, `·`, or `•`. Linked multi-author bylines or author+section headers kept by Readability at the top of articles match this pattern and are silently discarded.
- **Concrete scenario:** A Readability extraction starting with `[Alice Smith](https://site.example/alice) · [Bob Jones](https://site.example/bob)\n\nThe study found...` has its author line stripped, losing attribution for downstream Q&A/summarization.
- **Confidence:** Medium.

---

### Additional context I would check (not in diff)
- All callers of `<NotebookCard>` outside `src/app/page.tsx` (e.g., unit/component tests) to ensure they pass the newly required `sourceCount: number` prop.
- `drizzle/meta/_journal.json` and snapshots to confirm migrations `0008` and `0009` are registered in order.
