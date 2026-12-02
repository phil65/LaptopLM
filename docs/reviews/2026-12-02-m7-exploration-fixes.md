# Review: M7 exploration fixes (2026-12-02)

- What: branch `m7-explore-fixes` on `308fc75`: the fixes for the findings of the
  exploratory test of production (7.3 and 7.5, the coordinator's report), F1 to F13,
  commits `d4c84c4` to `1d6a6d3`; the review fixes follow in `58fa354`.
- Reviewer: Gemini 4 Neon (high), the diff `308fc75..1d6a6d3` with the repository as
  context, in two parts (server: `src/lib`, `src/worker`, `scripts`, migrations; UI:
  `src/app`, `src/components`, `e2e`). Focus: notes apart from the sources, the
  queue's quick jobs and the worker's second lane (concurrency, shutdown, leases),
  page ranges, title heuristics, converted-text cleanup, upload types, private
  addresses, the theme menu, React and E2E quality.
- Triage: Claude (Opus 5.5, the implementer). Each claim checked against the code;
  fixes with tests (unit, or E2E checked to fail without the fix).

## The exploration's findings

| # | Finding | Outcome |
| --- | --- | --- |
| F1 | Example notebooks without studio outputs | The seed's `--studio` (coordinator's run) now also starts a quiz and a presentation and writes a briefing doc through the report route's function (`seedReport`), off by default. Also: briefing notes read "Briefing doc" with their icon (the labels used `briefing_doc`, the route stores `briefing`). |
| F2 | Notes and reports auto-ticked, cited as sources | Fixed: a note's source starts unticked, "Select all" covers sources only, a note can still be ticked; migration 0016 (data only) unticks existing notes. Spec and README updated. |
| F3 | Mind map fully expanded, collapse/expand don't refit | Fixed: `foldLevel: 2` (opens with the main branches' children folded), Expand all and Collapse all refit; E2E checks the view is fitted after each (fails without the fix). |
| F4 | Saved answer titled with raw Markdown | Fixed: titled by its question (the user message before it), else the answer's first sentence without Markdown (`src/lib/notes/title.ts`). |
| F5 | Citation page = chunk start page | Fixed: chunks store their end page and its label (migration 0015); chat and studio-report citations of a chunk across a break carry it; one formatter, `pageDisplay(page, label, end?)`, reads "pp. 21–22 (PDF pp. 29–30)" in the chip, the search step and the source view. Chunks from before read as their start page until re-ingested. |
| F6 | Data table widens the page | Fixed: the viewer's article is one `minmax(0, 1fr)` column; the table scrolls in its own box. E2E at 1440 and 390 px asserts no sideways page scroll. Long source lists: no outer scrollbar in the browser check (10 sources, 1440 × 900). |
| F7 | PDF title = the department line, cut | Fixed: a "Title:" label wins, affiliations and the kind of thesis are skipped, a heading ending mid-phrase takes its wrapped line, a section heading ends the search (`src/lib/ingest/extract/title.ts`). Heuristic rather than a model-suggested title: deterministic, testable, no extra untrusted output. |
| F8 | `img-N`, "J¨oran", "[edit]", "[26]" | Fixed: image placeholders dropped and LaTeX spacing accents composed in docler's output (`converted-text.ts`); MediaWiki's `.mw-editsection` and `sup.reference` removed before Readability (which drops classes). |
| F9 | Text/URL jobs wait behind a PDF | Fixed: `job.quick` (migration 0014) for text, URL and note ingestion and notebook summaries; quick jobs first within an owner's turn, and a second worker lane that claims only quick jobs (so they run while the main lane converts). The main lane keeps reaping and sweeps. |
| F10 | Raw LaTeX in answers | Fixed: the chat's and the reports' instructions ask for Unicode plain-text math (`PLAIN_MATH`). |
| F11 | Summary starting with "It examines…" | Fixed: a cut meta opening stays when what follows starts with a pronoun pointing back; the prompt asks for the subject first. |
| F12 | Counts disagree | Fixed: "N of M sources selected" in the panel, "3 sources · 1 note" in the chat, header and home card count sources; failed sources show unticked and don't count. |
| F13 | Small items | Fixed: .txt and .md uploads (as text; text under other names is still refused); a damaged PDF/Office/image file says so; localhost and private IPs refused as added, a name resolving there fails with "Local and private addresses aren't allowed." without Retry (E2E's failing URL is now `*.invalid`); no tooltip from the focus moved after a collapse click; quiz feedback scrolled into view; light/dark/system in the user menu; empty note not "indexing"; search queries not double-quoted; data table title capitalized. Left open: the upload dialog staying open after a file (the Add sources dialog is 8.1/8.2's), noisy citations (`1` per table cell; a prompt change that would trade off precision), the presentation outline editor (not built). |

## How Gemini's findings were handled

Server part:

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | `.md`/`.txt` starting with an HTML comment or tag sniffs as HTML and is refused | Fixed: under a text file's name, HTML-sniffed bytes are text too (sanitized like every source, served as attachment with nosniff); tests with `<!-- … -->` and `<div align="center">`. |
| 2 | Studio reports' citations lack the end page | Fixed: the studio context selects it and sets it on passages across a break; test. |
| 3 | `--studio` doesn't wait for a written briefing doc's indexing when no other output started | Fixed: the script waits whenever outputs started or the report is there. |
| 4 | A report that fails while streaming leaves a failed note in the example | Fixed: deleted again; test with a content-filtered model. |
| 5 | Two lanes can run two isolated parsers (each capped at 1 GiB) or Chromium beside one in the 2 GB worker container | Left open for the coordinator: true in principle (the quick lane runs page and text parses, the main lane conversions, slides, audio). An OOM restarts the worker and the reaper retries the jobs (at most 3 attempts). Options: `mem_limit` 3g for the worker, or a lower RSS cap for the quick lane's parses. |
| 6 | `earlyTitle` stops at any rejected heading ("2025", "Slide 1"), not only sections | Fixed: only a section heading ends the search; tests. |
| 7 | `**Title: X**` kept the closing `**` | Fixed; test. |
| 8 | `F´ısica` (accent before a dotless i) not repaired | Fixed; test. |

UI part:

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | Studio tiles disabled when only a note is ticked | Fixed: the studio enables from what an output is made of (`searchedCounts`: ticked ready sources and notes), as the server reads it. |
| 2 | The note editor's indexing hint read the loaded text, not the edited one | Fixed: it gets the editor's text. |
| 3 | The page range lost when a chip opens the source view | Fixed: the open-source target carries the end page; test. |
| 4 | The theme E2E clicks the menu before hydration after a reload | Fixed: `clickWhenHydrated`. |
| 5 | The mind map refit E2E passes without `fit()` | Fixed: after each, "Fit to view" must change nothing; checked to fail with the `fit()` calls removed. |
| 6 | The expanded search steps still double-quote | Fixed: same `searchQueries`. |
| 7 | The quiz scroll E2E passes without scrolling | Fixed: answered in a 480 px high window, the feedback must be fully in view; checked to fail with the effect removed. |

## Gemini's report

### Server part

#### 1. Valid `.md`/`.txt` uploads starting with HTML comments or tags are rejected with HTTP 415
- **Location:** [src/lib/sources/files.ts:70-85](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/sources/files.ts#L70-L85) (interacting with [src/lib/sniff.ts:54-100](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/sniff.ts#L54-L100), [128-129](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/sniff.ts#L128-L129))
- **What is wrong:** `uploadType` only accepts `.txt`, `.md`, and `.markdown` files when `sniffFile` returns `result.type === "text"`. However, `sniffHead` checks `looksLikeHtml(head)` *before* `looksLikeText(head)`, and `HTML_TAGS` includes `"!--"`, `"div"`, `"h1"`, `"p"`, `"a"`, `"table"`, `"br"`, and `"b"`. Any Markdown or plain-text file beginning with an HTML comment or common GitHub README markup is sniffed as `"html"` rather than `"text"` and refused with HTTP 415 (note: if `"html"` were accepted for `TEXT_EXTENSIONS`, binary-byte checking via `looksLikeText` would still be needed since `looksLikeHtml` does not verify it; extraction already sanitizes uploaded files through `sanitizeMarkdown`, and storage serves `text/plain` with `attachment` + `nosniff`).
- **Concrete scenario:** A user uploads `AGENTS.md` from this repository (starts with `<!-- BEGIN:nextjs-agent-rules -->`) or a typical GitHub `README.md` starting with `<div align="center"><h1>Project</h1></div>`. `sniffFile` returns `{ ok: true, type: "html", contentType: "text/html" }`. `uploadType` falls through to `UPLOAD_TYPES_MESSAGE`, rejecting a valid Markdown file with HTTP 415 `"Upload a PDF, a Word or PowerPoint file, a text or Markdown file, or an image (PNG, JPEG, WebP)."`
- **Confidence:** High

---

#### 2. Studio reports (and studio outputs) drop `endPage`/`endPageLabel` on page-spanning citations
- **Location:** [src/lib/studio/context.ts:286-328](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/studio/context.ts#L286-L328) (and downstream [src/lib/studio-outputs/study.ts:181-184](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/studio-outputs/study.ts#L181-L184))
- **What is wrong:** The diff updated `block()` in `src/lib/studio/context.ts:75` to pass `endPage: null, endPageLabel: null` into `passageBlock` to satisfy the updated `SearchHit` type, but `readChunks()` neither selects `chunk.endPage` / `chunk.endPageLabel` nor populates them on the `ChatCitation` objects it puts into `context.passages`. Studio reports (`src/lib/studio/reports.ts`) resolve their citations directly from `context.passages` and render them with `AnswerMarkdown` (which passes `citation` to `pageDisplay(page, pageLabel, citation)`).
- **Concrete scenario:** A PDF chunk starts on physical page 29 (`pageLabel: "21"`) and ends on page 30 (`endPage: 30, endPageLabel: "22"`). When cited in chat, the citation chip displays `pp. 21–22 (PDF pp. 29–30)`. When the exact same chunk is cited in a briefing doc, FAQ, study guide, or timeline, `context.passages` omits `endPage` and `endPageLabel`, so the chip still displays only `p. 21 (PDF p. 29)`.
- **Confidence:** High

---

#### 3. `seed-examples.ts --studio` exits without waiting for a newly written briefing doc's note to be indexed
- **Location:** [scripts/seed-examples.ts:116-131](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/scripts/seed-examples.ts#L116-L131)
- **What is wrong:** When `seedReport(example, "briefing")` creates a briefing doc, `finishStudioNote` inserts its `kind: "note"` `source` row with `status: "queued"` and enqueues an ingest job delayed by `REINDEX_DELAY_MS` (3 seconds). However, `scripts/seed-examples.ts:126` only runs `waitUntilSettled` when `started.length > 0` (i.e. when `seedStudio` queued at least one of `audio`, `mind_map`, `quiz`, or `presentation`). When those four outputs already exist, `started.length` is `0`, so the script skips `waitUntilSettled` and exits immediately.
- **Concrete scenario:** All four studio outputs are already ready on an example notebook, and an operator runs `seed-examples.ts --studio` to add (or retry) the briefing doc. `seedStudio` returns `started: []`, `seedReport` writes the briefing doc (`source.status = "queued"`), `waitUntilSettled` is skipped, and the script exits 0. Until the worker finishes indexing the note, `copyNotebookInto` ([src/lib/notebooks/copy.ts:159](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/notebooks/copy.ts#L159), [189](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/notebooks/copy.ts#L189), which joins notes against `status = 'ready'` sources) silently omits the briefing doc from copies, and any indexing failure is never reported by the seed script.
- **Confidence:** High

---

#### 4. Failed `seedReport` leaves a `failed` studio note visible to read-only visitors of example notebooks
- **Location:** [src/lib/examples/seed.ts:498-509](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/examples/seed.ts#L498-L509) (interacting with [src/lib/sources/queries.ts:207-215](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/sources/queries.ts#L207-L215))
- **What is wrong:** `reportResponse` returns HTTP 200 and streams the report; if generation fails mid-stream (model error, timeout, `content-filter`, or empty text), `writeReport` marks the created studio note `status: "failed"`. `seedReport` sees `written?.status !== "ready"` and returns an error string, but does **not** delete the failed note row. Unlike `sources` (`src/lib/sources/queries.ts:210-211`) and `studioOutputs` (`src/lib/studio-outputs/queries.ts:273`), `sourcesPanel` returns `notes` unfiltered for read-only visitors.
- **Concrete scenario:** Running `seed-examples.ts --studio` hits a transient Gemini error or content filter while streaming the briefing doc. `seedReport` returns `"briefing: the report couldn't be written"` and leaves the `status: "failed"` note in the example notebook. Every visitor opening that example notebook now sees a failed briefing doc in the notes list that they cannot delete or retry, directly contradicting the comment in `seedReport` (`"a failed one is deleted first (visitors can't)"`).
- **Confidence:** High

---

#### 5. Two concurrent worker lanes exceed the 2 GiB worker container's memory isolation assumptions
- **Location:** [src/worker/index.ts:176-226](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/worker/index.ts#L176-L226) (interacting with [src/lib/ingest/isolated.ts:23-27](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/ingest/isolated.ts#L23-L27) and [compose.yml:165-166](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/compose.yml#L165-L166))
- **What is wrong:** The worker container has `mem_limit: 2g`, and `isolated.ts` caps each isolated child process at `MAX_ISOLATED_RSS = 1 GiB` specifically under the single-lane assumption (`"Kept well below the worker's 2 GB container limit (compose.yml) with the worker's own memory beside it"`). Running `main` and `quick` lanes concurrently in the same container allows two heavy subprocesses to run simultaneously — e.g. `main` running Chromium (`marp-cli`), `ffmpeg`, or an isolated `labels`/`markdown` child (up to 1 GiB) while `quick` runs an `isolatedHtml` or `isolatedMarkdown` child (up to another 1 GiB) — alongside the worker process itself and buffered payloads.
- **Concrete scenario:** While the `main` lane is rendering a presentation in Chromium or parsing a large PDF's page labels/Markdown (~800–1000 MiB), a user adds a complex/hostile URL whose `isolatedHtml` or `isolatedMarkdown` child grows toward 1 GiB on the `quick` lane. Combined container RSS exceeds 2 GiB before either child hits `MAX_ISOLATED_RSS`, causing the Linux OOM-killer to kill the worker container and abort the healthy `main`-lane job as well.
- **Confidence:** Medium

---

#### 6. `earlyTitle` aborts on any cover-page heading rejected by `documentTitle`, not only section headings
- **Location:** [src/lib/ingest/extract/title.ts:98-103](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/ingest/extract/title.ts#L98-L103)
- **What is wrong:** Line 102 checks `if (documentTitle(block.text) === null) return null;` with the comment `// "Abstract", "Contents": past the title page, the next heading is a section's.` However, `documentTitle` also returns `null` for headings with fewer than 2 letters (cover-page years like `## 2025`, Roman numerals `## I`, decorative glyphs), `PLACEHOLDER_TITLE` (e.g. `## Slide 1` in PPTX conversions), and `FILE_NAME` (e.g. a running header `## draft.pdf`). Any such heading before the real title causes `earlyTitle` to stop immediately and return `null` instead of continuing to the next heading.
- **Concrete scenario:** A converted PDF report or presentation begins with `## 2025\n\n## Annual Sustainability Report\n\nBody...` or `## Slide 1\n\n## Q4 Revenue Review`. Block 0 (`"2025"` / `"Slide 1"`) fails `documentTitle`, hitting line 102 and returning `null` instead of skipping it and extracting `"Annual Sustainability Report"` / `"Q4 Revenue Review"`.
- **Confidence:** High

---

#### 7. `earlyTitle` leaves trailing bold markers on full-line bold `Title:` headings
- **Location:** [src/lib/ingest/extract/title.ts:38](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/ingest/extract/title.ts#L38), [84-96](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/ingest/extract/title.ts#L84-L96)
- **What is wrong:** `TITLE_LABEL` strips leading `**` or `__` before `Title:`, but does not strip a matching closing `**` or `__` at the end of the captured remainder. Because `documentTitle`'s `WRAPPED` regex requires *both* an opening and closing delimiter, the unmatched trailing delimiter survives into the final title.
- **Concrete scenario:** `earlyTitle("**Title: A study of lighthouses**\n\nBody")` captures `rest = "A study of lighthouses**"`. `documentTitle(rest)` does not match `WRAPPED`, returning `"A study of lighthouses**"` as the source title.
- **Confidence:** High

---

#### 8. `cleanConvertedText` fails to repair LaTeX spacing accents before dotless `i` (`ı`)
- **Location:** [src/lib/ingest/extract/converted-text.ts:15-27](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/ingest/extract/converted-text.ts#L15-L27), [34-39](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/ingest/extract/converted-text.ts#L34-L39)
- **What is wrong:** `ACCENT_BEFORE_LETTER` only matches ASCII letters `([A-Za-z])` and `ACCENTS` omits `ı` (U+0131). `DOTLESS_I` only replaces `ı` when followed by a *combining* accent (`ı` + U+0301). When a PDF converter emits LaTeX's `\'\i`, `\"\i`, or `\^\i` in the same spacing-accent-before-letter form handled for other vowels (`´ı`, `¨ı`, `ˆı`), neither regex matches.
- **Concrete scenario:** `cleanConvertedText("Facultad de F´ısica, na¨ıve")` returns `"Facultad de F´ısica, na¨ıve"` unchanged instead of `"Facultad de Física, naïve"`.
- **Confidence:** High

### UI part

#### 1. Studio panel disables all outputs when only notes are ticked (broken caller of `selectionSummary`)
- **Location:** [studio-panel.tsx](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/studio/studio-panel.tsx#L93-L95) (broken by [data.ts](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/sources/data.ts#L117-L150))
- **What is wrong:** `selectionSummary(data)` was changed to count only `data.sources` and ignore `data.notes`. `chat-panel.tsx` was updated to use the new `searchedCounts(data)` (which includes ready, ticked notes), but `StudioPanel` still derives `enabled` from `selectionSummary(panel)`. The studio backend ([queries.ts](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/studio-outputs/queries.ts#L205-L218) and [context.ts](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/studio/context.ts#L214-L222)) queries `source` rows with `status = "ready"` and `selected = true` without excluding `kind = "note"`, so ticked notes are valid studio inputs.
- **Concrete scenario:** A notebook has 1 indexed, ticked note and either 0 sources or all sources unticked via "Select all sources". Chat displays `"0 sources · 1 note"` and allows asking questions, and the studio API would accept creating an output, but `selectionSummary(panel)` returns `selected: 0` (or `ready: 0`), leaving every Studio creation tile and rail shortcut disabled with `"Tick at least one ready source to create studio outputs."`
- **Confidence:** high

---

#### 2. `NoteMeta` checks stale initial `note.markdown` instead of the editor's current text
- **Location:** [note-view.tsx](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/sources/note-view.tsx#L280) (rendered from [note-view.tsx](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/sources/note-view.tsx#L556))
- **What is wrong:** `NoteMeta` hides the indexing spinner using `note.markdown.trim() !== ""`. Inside `NoteEditor`, `note` is the initial `NoteDetail` fetched once when the note was opened (`useNote` explicitly skips reloading editable notes at [note-view.tsx](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/sources/note-view.tsx#L112-L117)), while edits update local `markdown` state.
- **Concrete scenario:**
  1. User clicks **New note** (`note.markdown === ""`), writes text, and pauses so autosave runs. `listed` polls as `state === "indexing"`, but `note.markdown` is still `""`, so `"Indexing for the chat"` never appears.
  2. User opens an existing non-empty note (`note.markdown !== ""`), deletes all text, and saves. `listed` polls as `state === "indexing"`, and `note.markdown.trim() !== ""` is still `true`, so the empty note still shows `"Indexing for the chat"`.
- **Confidence:** high

---

#### 3. Clicking a cross-page citation chip drops the page range in `SourceView`
- **Location:** [answer-markdown.tsx](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/chat/answer-markdown.tsx#L103), [source-view.tsx](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/sources/source-view.tsx#L133), [open-source.ts](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/sources/open-source.ts#L12-L35)
- **What is wrong:** `CitationChip` ([answer-markdown.tsx](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/chat/answer-markdown.tsx#L64)) and `SearchSteps` ([conversation.tsx](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/chat/conversation.tsx#L137)) pass the citation/passage to `pageDisplay` so multi-page passages format as ranges, but `onClick` calls `openSourceAt({ sourceId, passage, page, pageLabel })` without `endPage`/`endPageLabel`, `asTarget` strips them, and `SourceView` calls `pageDisplay(target.page, target.pageLabel)`.
- **Concrete scenario:** A PDF citation spans printed pages 21–22 (PDF pages 29–30). Hovering the chip shows `pp. 21–22 (PDF pp. 29–30)`, but clicking it opens `SourceView` whose header bar displays `p. 21 (PDF p. 29)`.
- **Confidence:** high

---

#### 4. Flaky E2E test: clicks SSR `Guest` menu button right after `page.reload()` without waiting for hydration
- **Location:** [guest-notebook.e2e.ts](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/e2e/guest-notebook.e2e.ts#L81-L84)
- **What is wrong:** After `await page.reload()`, `await expect(html).toHaveClass(/\bdark\b/)` succeeds immediately because `next-themes` applies `.dark` via its blocking inline `<script>` during HTML parsing, before React hydrates. `UserMenu` is SSR'd inside a `<Suspense>` boundary ([page.tsx](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/page.tsx#L34-L36)), so clicking `Guest` without `clickWhenHydrated(...)` (unlike [layout.e2e.ts](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/e2e/layout.e2e.ts#L79)) races with hydration.
- **Concrete scenario:** Under parallel E2E load, `page.getByRole("button", { name: "Guest" }).click()` fires on the server-rendered button before Radix's click handler attaches; the dropdown never opens and `page.getByRole("menuitemradio", { name: "System" }).click()` times out.
- **Confidence:** high

---

#### 5. Mind map refit E2E check passes even when `fit()` is never called
- **Location:** [mind-map.e2e.ts](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/e2e/mind-map.e2e.ts#L78-L99)
- **What is wrong:** The test checks `expect.poll(inside).toBe(true)` after `Collapse all` and `Expand all` to verify refitting, but fails to test refitting for two reasons:
  1. `mockMindMap` ([mock.ts](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/lib/ai/mock.ts#L271-L284)) produces only depth 0–2 (`0`, `0.0`, `0.0.0`), which `Markmap.create` already fits inside the SVG frame on load. If `map?.fit()` were removed from both buttons, `Collapse all` merely hides `0.0.0` (leaving `0` and `0.0` inside) and `Expand all` restores `0.0.0` to its already-fitted position inside the frame, so both assertions still pass.
  2. Even if `Collapse all` zoomed in enough that an un-refitted `Expand all` would overflow, `expandAll()` animates over `MAP_OPTIONS.duration` (300 ms): `node("0.0.0")` enters at its parent's position (inside the frame), so `expect.poll(inside).toBe(true)` passes immediately on an early frame before the animation finishes moving the node out of bounds.
- **Concrete scenario:** Removing `map?.fit()` from both `"Expand all"` and `"Collapse all"` in [mind-map.tsx](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/studio/viewers/mind-map.tsx#L243-L255) leaves `e2e/mind-map.e2e.ts` passing.
- **Confidence:** high

---

#### 6. Expanded search steps still double-quote phrase queries
- **Location:** [conversation.tsx](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/chat/conversation.tsx#L129)
- **What is wrong:** The summary line at line 105 was updated to use `searchQueries(...)`, but the per-step row inside the expanded `<details>` still wraps `step.query` unconditionally in `“{step.query}”`.
- **Concrete scenario:** The model searches for `"Bell Rock" 1955 keeper`. Collapsed, the header shows `Searched: "Bell Rock" 1955 keeper`; expanding it displays `“"Bell Rock" 1955 keeper”`.
- **Confidence:** high

---

#### 7. Quiz feedback scroll E2E assertion passes without scrolling
- **Location:** [quiz-flashcards.e2e.ts](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/e2e/quiz-flashcards.e2e.ts#L111-L112)
- **What is wrong:** The test runs at `Desktop Chrome`'s default `1280×720` viewport with mock Question 2 (a single-line question, four short single-line options, and one short `"Right!"` explanation box, totaling ~550 px from the top of the viewport). `<output>` is already completely inside the viewport with no overflow before the `scrollIntoView` effect runs.
- **Concrete scenario:** Deleting the `useEffect` in [quiz.tsx](file:///home/phil65/dev/.laptoplm-worktrees/explore-fixes/src/app/notebooks/[id]/studio/viewers/quiz.tsx#L139-L146) still passes `await expect(feedback).toBeInViewport()`.
- **Confidence:** high
