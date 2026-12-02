# Review: the last feature batch before the freeze (2026-12-02)

- What: the five commits after `0ab6be9`: `feat(usage)` (today's usage in the user
  menu, `src/lib/usage/summary.ts`, `/api/usage`, the studio notice's link),
  `feat(audio)` (playback speed, transcript lines that seek), `feat(chat)` (Configure
  chat per notebook, migration 0018, Copy on answers, `pageDisplay` moved to
  `src/lib/citation-place.ts`), `feat(notes)` (Markdown export of one note and of all),
  `feat(home)` (title search); fixes in the commit after them.
- Reviewer: Gemini 4 Neon (high), range `0ab6be9..HEAD` with the repository, in two
  parts (the diff is 135k characters without drizzle's snapshot): usage, audio, home
  and their E2E (425 s); chat, notes, actions, routes, schema and migration (572 s).
  Focus: the summary against the limits it mirrors, leaks through `/api/usage`, the
  player's seek and speed store; the custom chat instruction staying user text inside
  the boundary, validation and authorization of settings and exports, escaping in
  the Markdown files, the editor's flush before an export.
- Triage: Claude (Opus 5.5, the implementer). Each finding checked against the code;
  every fix but the menu's has a unit test that failed before it (the menu's is in
  `e2e/usage.e2e.ts`).

## How the findings were handled

| # | Finding | Outcome |
| --- | --- | --- |
| 1.1 | Home search: deleting down to one notebook hides the box but keeps the query, hiding the last notebook | Fixed: the filter applies only while the box is shown |
| 1.2 | Player: a queued `loadedmetadata` of an earlier track takes the new track's pending seek; a pending seek survives `play()` and errors | Partly fixed. The first half doesn't happen: the media load algorithm removes the element's queued event tasks when `src` changes. Hardened anyway: the pending seek applies only when `currentSrc` is its track. The second half is real: `play()` of another track and `onError` now drop it |
| 1.3 | Speed store: storage that refuses a write keeps an older value, which wins; another tab's removal or `clear()` is ignored | Fixed: a choice made in this tab or another one wins over storage; storage events with the key or with `key === null` update it. Test with a fake window whose storage refuses writes |
| 1.4 | `/api/usage` returns the raw ratio, which follows everyone's spending (the demo's budget, the guests' pool) to 15 digits: an activity oracle | Fixed: whole percent on the server (at the default $10, a step is 10 cents). Showing the tightest limit is intended (it's what refuses the next call). Test |
| 1.5 | Usage: a failed refresh is hidden behind cached counts; 401 and 404 are retried | Fixed: an error shows instead of the old counts, no retries (the menu loads again on its next opening) |
| 1.6 | Usage: non-menu content inside `role="menu"` can't be reached with the arrow keys or read | Fixed: the usage block is one menu item (selecting it does nothing, the menu stays open), named by the whole summary ("Usage today: AI budget 0% used. Audio overviews: 3 of 3 left. …"). Checked with the keyboard in a browser; E2E asserts the name |
| 2.1 | Export: a PDF's page label goes into the Sources list unescaped | Fixed: the place is escaped like the source's title. Test with `![](https://evil.example/p)` as the label |
| 2.2 | Export: note and notebook titles go into headings unescaped (an answer's title from its first sentence can hold raw HTML; `Topic #` loses its `#`) | Fixed: titles are escaped, and raw HTML in a note's text is escaped too (`escapeRawHtml`: a backslash before each HTML node's `<`, parsed as the app's renderer parses, code untouched), so a viewer shows as text what the app shows as text. Tests |
| 2.3 | The editor's export downloads after a 404 stopped the saver, and misses what was typed during the save | Fixed: `saveAll` saves until nothing new was typed, as Back does, and returns false once the editor closed (a deleted note: no download) |
| 2.4 | Copy: empty table cells are dropped, shifting columns | Fixed: every cell is kept. Test |
| 2.5 | Configure chat: an earlier opening's late answer closes the new dialog or fills it with older settings | Fixed: only the latest opening's answer counts (a counter ref) |
| 2.6 | One note's download serves a studio note still being written | Fixed: 409 "This note isn't written yet." (as "Export all" leaves it out). Test |

## Gemini's report: part 1 (usage, audio, home)

### Findings

1. **High** — [`src/components/own-notebooks.tsx:22-52`](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/components/own-notebooks.tsx#L22-L52)
   - **What is wrong:** The search input is only rendered when `notebooks.length > 1` (line 29), but `query` state (line 22) is still applied to filter `notebooks` (line 24) when `notebooks.length <= 1`. Because `deleteNotebookAction` refreshes the home page via `revalidatePath("/")`, `<OwnNotebooks>` remains mounted with its previous `query` state when the list shrinks to 1 notebook, unmounting the search input while leaving the filter active.
   - **Scenario:** User has two notebooks, `"Alpha"` and `"Beta"`. User types `"Beta"` in the search box, then deletes `"Beta"` from its card menu. `notebooks` updates in place to `[{ title: "Alpha" }]` (`notebooks.length === 1`). The search input disappears, `query` remains `"Beta"`, `shown` is `[]`, and the page displays `No notebook's title matches “Beta”.` — hiding `"Alpha"` with no UI control to clear the filter short of a full page reload or creating another notebook.
   - **Confidence:** High

2. **Medium-High** — [`src/app/notebooks/[id]/studio/audio-player.tsx:97-130`](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/app/notebooks/[id]/studio/audio-player.tsx#L97-L130), [`src/app/notebooks/[id]/studio/audio-player.tsx:258-273`](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/app/notebooks/[id]/studio/audio-player.tsx#L258-L273)
   - **What is wrong:** Two state/race defects around `pendingSeek`:
     1. `onLoadedMetadata` (lines 258–264) unconditionally clears `pendingSeek.current` and checks `pending.src === loaded.current?.src`, comparing two React refs that `seek()` updated together rather than checking whether the event actually came from that track (`event.currentTarget.currentSrc`). An already-queued `loadedmetadata` event from an earlier track can consume and discard the new track's pending seek.
     2. Neither `play()` (lines 97–113) nor `onError()` (lines 269–273) clears `pendingSeek.current`. A pending seek from a failed or superseded `seek()` survives and fires later when the user clicks Play expecting `0:00`.
   - **Scenario:**
     - *Swallowed seek:* Track A is loading and queues a `loadedmetadata` event task. Before it runs, the user clicks a transcript line at `45s` on Track B (`seek(B, 45)`), setting `loaded.current = B` and `pendingSeek.current = { src: B, seconds: 45 }`. Track A's queued `loadedmetadata` runs, sees `pending.src === loaded.current?.src` (`B === B`), clears `pendingSeek.current = null`, and seeks before Track B loads; when Track B's own `loadedmetadata` fires, `pendingSeek.current` is `null` and Track B plays from `0:00`.
     - *Stale seek:* User clicks a transcript line at `60s` on Track A (`seek(A, 60)`). Track A fails transiently (`onError` leaves `pendingSeek.current` set), or the user calls `play(B)` then `play(A)` before metadata loads. Clicking Play on Track A reloads it and jumps to `60s` instead of starting from `0:00`.
   - **Confidence:** High

3. **Medium-High** — [`src/app/notebooks/[id]/studio/playback-speed.ts:22-54`](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/app/notebooks/[id]/studio/playback-speed.ts#L22-L54)
   - **What is wrong:** The in-memory `chosen` fallback and `storage` listener conflict in two ways:
     1. `speedSnapshot()` (line 50) only falls back to `chosen` when `getItem(SPEED_KEY) === null` (or `getItem` throws). If `localStorage` already holds an older value and `setItem` later throws (e.g., `QuotaExceededError` or read-only storage), `getItem` still returns the stale value and `chosen` is ignored.
     2. `storeSpeed()` (line 25) sets `chosen = speed` even when `setItem` succeeds, and `subscribeSpeed()` (line 37) ignores `StorageEvent` with `event.key === null` (`localStorage.clear()`). Consequently, clearing or removing the key from another tab cannot reset the speed in this tab.
   - **Scenario:**
     - *Storage write failure:* `localStorage` already stores `"1.5"` and hits quota. User selects `2×` -> `storeSpeed(2)` sets `chosen = 2`, `setItem` throws and is caught, `CHANGED` fires -> `speedSnapshot()` reads `stored = "1.5"` (`!== null`), ignores `chosen`, and returns `1.5`. Playback speed stays stuck at `1.5×`.
     - *Cross-tab removal/clear:* Tab 1 sets speed to `1.5×` (`chosen = 1.5`, stored `"1.5"`). Tab 2 calls `localStorage.removeItem("laptoplm:audio-speed")` (or `localStorage.clear()`). On `removeItem`, `speedSnapshot()` sees `stored === null && chosen !== null` and keeps returning `1.5`; on `clear()`, `event.key` is `null !== SPEED_KEY` so `onChange` is never invoked.
   - **Confidence:** High

4. **Medium** — [`src/lib/usage/summary.ts:57-68`](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/lib/usage/summary.ts#L57-L68), [`src/lib/usage/summary.ts:141`](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/lib/usage/summary.ts#L141), [`src/app/api/usage/route.ts:6-17`](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/app/api/usage/route.ts#L6-L17)
   - **What is wrong:** `budgetUsed()` returns the raw, unrounded IEEE-754 ratio `max(spent.user / share, spent.total / daily, [spent.guests / guestsDaily])`, and `GET /api/usage` exposes it verbatim with no rounding/coarsening and no rate limit to any authenticated user (including one-click anonymous guests). Even when the caller has `$0` personal spend, `budgetUsed` directly reflects global (`spent.total`) and guest-pool (`spent.guests`) spend including live in-flight `reserved` estimates and `settled` costs from all other users.
   - **Scenario:** An attacker creates a guest session (`spent.user === 0`) and polls `GET /api/usage`. Every time another user or guest triggers an AI call, `budgetUsed` jumps immediately by `estimate / limit` to ~15 significant digits and then shifts to `cost / limit` upon settlement. Combined with the public default caps (`DAILY_BUDGET_USD=10`, `GUESTS_DAILY_BUDGET_USD=4`), this acts as a real-time cross-tenant activity and sub-cent spending oracle—even though the UI only renders `Math.round(data.budgetUsed * 100)`.
   - **Confidence:** High

5. **Medium** — [`src/components/user-menu.tsx:43-47`](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/components/user-menu.tsx#L43-L47), [`src/components/user-menu.tsx:144-160`](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/components/user-menu.tsx#L144-L160)
   - **What is wrong:** `<Usage>` caches `/api/usage` in SWR's global cache across menu unmounts and only renders the error state when `error && !data` (line 155). After the menu has been opened once, reopening it renders stale cached counts with no refreshing indicator, and any subsequent revalidation failure (network failure, 500, or expired 401 session) is completely hidden because stale `data` is truthy. In addition, `fetchUsage` discards the HTTP status and `useSWR` omits `shouldRetryOnError` (unlike the app's other SWR hooks), so permanent 401/404 responses keep triggering SWR's retry loop while the menu stays open.
   - **Scenario:** User opens the user menu once (SWR caches `Infographics: 3 of 3 left`) and closes it. After exhausting their daily infographics and getting a 429 refusal, the user clicks `"See your usage"` while offline or when `/api/usage` returns 500/401. Because cached `data` exists, `error && !data` is `false` and the menu silently displays stale `"3 of 3 left"` with no error message.
   - **Confidence:** High

6. **Medium** — [`src/components/user-menu.tsx:103-137`](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/components/user-menu.tsx#L103-L137), [`src/components/user-menu.tsx:152-201`](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/components/user-menu.tsx#L152-L201)
   - **What is wrong:** `<Usage>` renders non-menu elements (`<section aria-label="Usage today">`, `<h3>`, `<Progress>` with `role="progressbar"`, `<dl>/<dt>/<dd>`, and `<p>`) directly inside Radix `<DropdownMenuContent>` (`role="menu"`). ARIA `menu` only allows menuitem/group/separator children; Radix moves focus into the modal menu and restricts keyboard navigation to ArrowUp/ArrowDown across menu items, putting screen readers into application/forms mode.
   - **Scenario:** A keyboard or screen-reader user hits a daily quota limit and activates `"See your usage"`. `showUsage()` opens the `DropdownMenu`, moving focus to the menu / first menu item (`"Sign in with GitHub"` or `"Light"`). Arrow keys cycle only through the menu items (`Sign in with GitHub`, `Light`, `Dark`, `System`, `Sign out`) and Tab is trapped by the modal menu, so the `"Usage today"` region is skipped and unreachable via standard menu navigation.
   - **Confidence:** High

## Gemini's report: part 2 (chat, notes)

### 1. Unescaped PDF `pageLabel` injected into Markdown export (`src/lib/notes/export.ts:47-50`)

- **What is wrong:** `noteMarkdown` escapes `citation.sourceTitle` with `escapeInline(...)` so untrusted source metadata cannot inject Markdown syntax into the exported `.md` file, but appends `where` (`pageDisplay(citation.page, citation.pageLabel, citation)`) completely unescaped on line 50. `pageLabel` and `endPageLabel` come from an uploaded PDF's untrusted `/PageLabels` `/P` prefix, which `normalizeLabel` ([src/lib/ingest/page-labels.ts](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/lib/ingest/page-labels.ts#L61-L75)) only caps at 32 code points and strips control/bidi characters from—leaving Markdown links, images, and raw HTML intact.
- **Concrete scenario:** A malicious PDF defines a `/PageLabels` prefix of `![](https://evil.ex/p)` or `[verify](https://evil.ex)` (22–24 chars, within `MAX_LABEL = 32`). A chat answer or studio report citing that page is saved as a note and exported. `noteMarkdown` emits:
  ```markdown
  - \[1\] Report, p. ![](https://evil.ex/p) (PDF p. 1)
  ```
  Opening the downloaded `.md` file in a Markdown viewer/editor (e.g., Obsidian, VS Code, GitHub) renders an active external image (triggering an outbound request) or a disguised link, bypassing the export's Markdown escaping.
- **Confidence:** high

---

### 2. Unescaped note and notebook titles in exported Markdown headings (`src/lib/notes/export.ts:19-21`, `:40`, `:63`)

- **What is wrong:** `headingText` only collapses whitespace (`title.replaceAll(/\s+/g, " ").trim()`) and does not escape Markdown or HTML syntax (despite the comment on line 18). Both `noteMarkdown` (`${"#".repeat(level)} ${title}`) and `notesMarkdown` (`# ${headingText(notebookTitle)}`) interpolate it raw.
- **Concrete scenario:**
  1. **Untrusted content:** A user asks `"?"` (no alphanumeric characters) and saves an answer whose first line starts with raw HTML, e.g., `<img src="https://evil.ex/p"> Details here.` (`sanitizeMarkdown` leaves raw HTML nodes intact, and `answerTitle` in [src/lib/notes/title.ts](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/lib/notes/title.ts#L37-L41) falls back to `firstSentence(answer)`, whose `plainLine` does not strip HTML tags). Exporting the note emits `# <img src="https://evil.ex/p"> Details here.` unescaped.
  2. **Corrupted plain titles:** A note or notebook titled `Topic #` exports as `# Topic #`, where CommonMark treats the trailing `#` as an optional ATX closing sequence and strips it, rendering the heading as `Topic`.
- **Confidence:** high

---

### 3. `beforeExport` still downloads after `notFound`/stop and drops edits typed while flushing (`src/app/notebooks/[id]/sources/note-view.tsx:231-237`, `:577-580`)

- **What is wrong:** `NoteEditor`'s `beforeExport` calls `saver.flush(draft.current)` once, and `NoteMenu.exportNote` triggers `startDownload` whenever `beforeExport()` resolves truthy—without checking `mounted.current`, whether the saver stopped due to `notFound`/deletion, or whether the user typed more during the flush (unlike `back()` at [note-view.tsx](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/app/notebooks/[id]/sources/note-view.tsx#L532-L545), which loops until `draft.current === saving` and checks `mounted.current`). In [note-autosave.ts](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/app/notebooks/[id]/sources/note-autosave.ts#L112-L135), a `notFound` save failure sets `this.#stopped = true`, causing `saver.flush(...)` to return `true` (`this.#stopped || !this.isDirty(draft)`).
- **Concrete scenario:**
  1. User edits a note in tab A while tab B deletes it, then clicks **Export as Markdown**. `saver.flush` gets `{ ok: false, notFound: true }`, sets `#stopped = true`, closes the editor, and resolves to `true`. `exportNote()` then calls `startDownload("/api/notes/<id>/markdown")`, triggering a download against a `404` JSON error response.
  2. User edits a note (`"v1"`), clicks **Export as Markdown** (the `modal={false}` menu closes immediately), and types `"v2"` while the save for `"v1"` is in flight. Once `"v1"` finishes saving, `saver.flush(draft1)` resolves `true` and downloads stale `"v1"` without `"v2"`.
- **Confidence:** high

---

### 4. `plainText` drops empty Markdown table cells, shifting columns left (`src/app/notebooks/[id]/chat/copy-text.ts:83-86`, `:26-31`)

- **What is wrong:** `children()` filters out empty strings (`.filter((text) => text !== "")`) before joining. Both `case "table"` and `case "tableRow"` use `children(row, "\t")` to emit tab-separated rows, which deletes every blank cell instead of keeping an empty column between tabs.
- **Concrete scenario:** A chat answer contains a 3-column table with an empty middle cell:
  ```markdown
  | Name | Notes | Year |
  | ---- | ----- | ---- |
  | Foo  |       | 2024 |
  ```
  Clicking **Copy** writes `Name\tNotes\tYear\nFoo\t2024` to the clipboard, shifting `2024` into the `Notes` column when pasted into a spreadsheet or document.
- **Confidence:** high

---

### 5. Race condition in `ConfigureChat.show()` closes the reopened dialog or displays stale settings (`src/app/notebooks/[id]/chat/configure-chat.tsx:46-59`, `:83-88`)

- **What is wrong:** `show()` starts `getChatSettingsAction` with no request-sequence / cancellation guard, and `<SettingsForm>` only reads `initial` once on mount (`useState(initial.goal)`, etc.) without a `key`.
- **Concrete scenario:** User clicks **Configure** (request #1 starts), closes the dialog while it is loading, and immediately clicks **Configure** again (request #2 starts):
  - If request #1 fails after #2 opened the dialog, #1 calls `setOpen(false)` and dismisses the newly opened dialog with an error toast.
  - If request #1 resolves first with older settings (e.g., another tab updated settings in between), `<SettingsForm>` mounts with #1's data; when #2 resolves with newer settings, `setSettings(result.settings)` updates `initial`, which `<SettingsForm>` ignores—so saving silently overwrites the newer settings.
- **Confidence:** high

---

### 6. `noteDownload` serves non-ready (`streaming` or `failed`) studio notes (`src/lib/notes/download.ts:29-37`)

- **What is wrong:** `notesForExport` ([src/lib/notes/queries.ts](file:///home/phil65/dev/.laptoplm-worktrees/final-batch/src/lib/notes/queries.ts#L278)) excludes notes with `status !== "ready"`, and the UI disables individual export when `note.status !== "ready"`, but `noteDownload` calls `getNote` without checking `note.status`.
- **Concrete scenario:** A studio report is still `streaming` or has `failed` (stored `markdown` is `""`). A direct request or click from a stale tab to `GET /api/notes/<noteId>/markdown` returns `200 OK` with an empty `# <title>\n` Markdown attachment instead of rejecting it (e.g., `404` or `409`).
- **Confidence:** high
