# Review: M1 milestone, UI (2026-12-01)

- What: the UI part of M1's range, up to `31c9f69`: the sources panel, the
  source view, the chat column, their actions and routes
  (`src/app/notebooks/[id]/`). The server part is a review of its own.
- Reviewer: Gemini 4 Neon (high), diff only.
- Triage and fixes: an Opus subagent in a worktree (branch
  `m1-ui-review-fixes`). Each finding reproduced first: an E2E test in
  `e2e/sources-edges.e2e.ts` per fixed finding (held or rewritten requests
  through `page.route()`, so each race happens every time), all nine failing
  on `31c9f69` and passing after the fixes (also with `--repeat-each=3`).

## How the findings were handled

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | A drop into the add dialog uploads every file twice (portal bubbling) | Fixed (`e623c83`): the panel takes only drags over its own DOM; the dialog takes drops anywhere on it and stops them |
| 2 | Overlapping selection saves race and drop the final choice | Fixed in part (`1c9fbed`): out-of-order commits can't happen (Next sends Server Actions one at a time, `server-actions.md`, "Sequential dispatch"); the real part was an earlier save's reload showing the state before the next save (a checkbox flipping back for a moment). No reloads while saves are on their way, one after the last |
| 3 | Polling never stops on errors; 401 and 5xx hidden | Fixed (`907750f`): the panel shows "You're signed out" (sign-in link) or "Couldn't load the sources" (Try again); 401 and 404 aren't retried. Not quite as reported: SWR's interval skips while an error is cached, but its error retry went on with backoff forever |
| 4 | Topic chips write only to sessionStorage; a mounted chat input never hears of it | Fixed (`4bfbccb`): `chat-draft.ts`, sessionStorage plus an event on window, `useChatDraft()` for M2's input; the toast no longer names a chat input M1 doesn't have |
| 5 | The source view's retry caches "queued" under the "failed" key | Fixed (`a7501d5`): reproduced as a view stuck on "Reading this source…" for good; now one key, reloaded when the list's copy changes. The second part (summary and topics written after "ready") rejected: they're in the same update as the status (`src/lib/ingest/job.ts`) |
| 6 | The header misses none -> ready summary transitions | Fixed (`9b07c05`): any change to "ready" refreshes |
| 7 | Uploads go on after unmount; parallel uploads race the source limit | Fixed in part (`896be45`): leaving aborts the running uploads and drops the waiting ones. The limit race rejected: the count is checked under the notebook's row lock (`src/lib/sources/files.ts`; "five parallel uploads at 48 of 50: exactly two succeed" in `files.test.ts`, the same for text in `queries.test.ts`) |
| 8 | A source removed meanwhile gives an error and a success toast | Fixed (`b6033d3`) |
| 9 | Unguarded `new URL(link).host` can crash the source view | Rejected: `safeHref` returns `parsed.href` of a URL that parsed (parses again), `null`, or a `#fragment`; a URL source's `originalUrl` is http(s) by `httpUrl` (`src/lib/sources/queries.ts`) and its `finalUrl` is `url.href` from the guarded fetch, so neither is a fragment; `""` gives `null` (no link, no `new URL`) |
| 10 | Websites tab hides the general error behind line errors; an add closes the dialog after a tab switch | First part rejected: with too many URLs Zod 4 reports only the list's issue (checked: 5 URLs, at most 3, one invalid -> only "Add at most 3 URLs at once"), and the line indices are those of the list the form sent. Second part fixed (`e82a79e`) |

## Gemini's report

### 1. Dropping files into the Upload dialog uploads every file twice (React Portal event bubbling)
- **Location:** `src/app/notebooks/[id]/sources/add-sources-dialog.tsx:100` and `src/app/notebooks/[id]/sources/sources-panel.tsx:53` (with `sources-panel.tsx:89`)
- **What is wrong:** `<AddSourcesDialog />` is rendered as a React child of `<section onDrop={...}>` in `SourcesPanel`. In React, synthetic events propagate through the React component tree even across `DialogPortal`. `UploadTab`'s `onDrop` calls `upload([...event.dataTransfer.files])` without `event.stopPropagation()`, so the event bubbles to `SourcesPanel`'s `onDrop` and invokes `upload(...)` a second time. `onDragEnter`/`onDragOver`/`onDragLeave` also bubble through the portal, showing `SourcesPanel`'s drop overlay behind the open dialog and triggering uploads if a file is dropped anywhere else inside the dialog (e.g., on the Websites or Text tabs).
- **Concrete scenario:** User clicks "Add sources" and drops `report.pdf` onto the Upload tab's drop zone -> `UploadTab.onDrop` enqueues `report.pdf`, then the bubbled event hits `SourcesPanel.onDrop` and enqueues `report.pdf` again -> two duplicate upload rows appear, two concurrent `POST /api/notebooks/[id]/sources/upload` requests fire, and two identical sources are created (or the second hits a duplicate/limit error).
- **Confidence:** high

---

### 2. Concurrent source selection updates race and drop the user's final choice
- **Location:** `src/app/notebooks/[id]/sources/source-list.tsx:82` (callers at `source-list.tsx:107`, `source-list.tsx:147`)
- **What is wrong:** `useSelection` performs an optimistic `mutate(..., { revalidate: false })`, fires the server action concurrently without serializing or queueing requests, and then calls `await mutate()`. Clicking "Select all" and a row checkbox (or toggling multiple rows quickly) sends overlapping POSTs that can commit out of order on the server, and an earlier action's `await mutate()` (or an in-flight 2s background poll) can overwrite a newer optimistic selection.
- **Concrete scenario:** In a notebook with 10 selected sources, the user follows the common M2 scoping flow: uncheck "Select all" (`setAllSourcesSelectedAction({ selected: false })`) and immediately check Source A (`setSourceSelectedAction({ id: A, selected: true })`) -> if the multi-row update commits after the single-row update, Source A ends up unselected in the DB and flips back off in the UI on revalidation; even if they commit in order, the first action's `mutate()` can revert Source A mid-flight.
- **Confidence:** high

---

### 3. Workspace polling never stops on errors, and non-404 errors (e.g., 401 session expiry) are silently hidden
- **Location:** `src/app/notebooks/[id]/sources/workspace.tsx:78` and `src/app/notebooks/[id]/sources/sources-panel.tsx:29`
- **What is wrong:** `useSWR` is configured with `fallbackData: initial`, so `data` remains populated with the last snapshot even when `error` is set. `nextInterval = panelInterval(data)` does not check `error`. Furthermore, `SourcesPanel` only handles `loadError.status === 404` and neither `SourcesPanel` nor `ChatPanel` surfaces 401/5xx errors.
- **Concrete scenario:** A notebook has a `processing` source (or `pending` summary) when the notebook is deleted in another tab (`404`) or the user's session expires (`401`) -> `data` retains the stale pending status, so `panelInterval(data)` stays `2000` and polls `/api/notebooks/[id]/sources` every 2 seconds indefinitely. On `401` or `500`, the UI stays stuck showing "Reading your sources…" spinners forever with no error or sign-in prompt.
- **Confidence:** high

---

### 4. M2 handoff: topic chips write only to `sessionStorage` and cannot notify an already-mounted `ChatPanel`
- **Location:** `src/app/notebooks/[id]/sources/source-view.tsx:76` and `src/app/notebooks/[id]/sources/data.ts:125`
- **What is wrong:** Clicking a topic chip calls `storeChatDraft(notebookId, topicPrompt(topic), window.sessionStorage)` and displays `toast.success("Added to the chat input")` (which is already misleading in M1, where no chat input exists—unlike `SuggestedQuestions` in `chat-panel.tsx`, which disables them with "Chat comes next"). Because `SourcesPanel` and `ChatPanel` are mounted side-by-side on desktop (`lg`) and the DOM `storage` event never fires in the same tab that called `setItem`, there is no reactive signal for M2's `ChatPanel` to pick up the draft.
- **Concrete scenario:** In M2 on desktop, a user has `ChatPanel` mounted beside `SourcesPanel`, opens a source, and clicks a topic chip -> `sessionStorage` is updated, the toast claims it was added to the chat input, but the mounted chat input never receives the text unless the user reloads the page.
- **Confidence:** high

---

### 5. `SourceView` `retry()` pollutes the `"failed"` SWR cache key and can show stale state on re-failure or post-`ready` updates
- **Location:** `src/app/notebooks/[id]/sources/source-view.tsx:57` and `src/app/notebooks/[id]/sources/source-view.tsx:72`
- **What is wrong:** `SourceView` keys SWR on `[sourceKey(id), listed?.status, listed?.title, listed?.note]`. When `retry()` succeeds, it runs `Promise.all([mutate(), refreshList()])`. `mutate()` revalidates the *current* key (`[..., "failed", ...]`) with the server's new `"queued"` payload, caching `{ status: "queued" }` under the `"failed"` key before `refreshList()` shifts the key to `"queued"`. Also, if source summary/topics are generated asynchronously after `status` becomes `"ready"`, or a retried source fails again with a new error within one 2s poll interval, the key does not change and `SourceView` never refetches.
- **Concrete scenario:** User clicks Retry on a failed source inside `SourceView` -> `mutate()` writes `{ status: "queued" }` into SWR cache key `[url, "failed", title, note]`. The retry fails again quickly (within SWR's 2s `dedupingInterval`) -> `listed.status` returns to `"failed"`, switching back to the polluted key and displaying "Reading this source…" (or the old error) instead of the new failure. *(Also check the ingestion pipeline to verify `summary`/`topics` are always written before `status` transitions to `"ready"`.)*
- **Confidence:** high (for `retry()` cache pollution) / medium (for async source-guide updates)

---

### 6. `router.refresh()` misses `"none" -> "ready"` (and `"failed" -> "ready"`) summary transitions, leaving the header emoji stale
- **Location:** `src/app/notebooks/[id]/sources/workspace.tsx:94`
- **What is wrong:** The effect only refreshes server-rendered header data when `previous.current === "pending" && summaryStatus === "ready"`. If a source ingests and the summary job completes within a single 2-second poll window (or between SSR and mount revalidation), `summaryStatus` jumps directly from `"none"` (or `"failed"`) to `"ready"` without the client ever observing `"pending"`.
- **Concrete scenario:** User opens a new notebook (`summaryStatus: "none"`), pastes a short text source, and ingestion + summarization finish in <2s (while `summaryStatus` was still `"none"` on the immediate post-add `mutate()`). The next poll receives `summaryStatus: "ready"`, `previous.current === "pending"` is false, `router.refresh()` never runs, and the auto-picked notebook emoji does not appear in the header until a manual page reload.
- **Confidence:** high

---

### 7. Upload queue keeps firing requests after unmount and triggers concurrent uploads against per-notebook limits
- **Location:** `src/app/notebooks/[id]/sources/workspace.tsx:105` and `src/app/notebooks/[id]/sources/upload.ts:22`
- **What is wrong:** `NotebookWorkspace` has no unmount cleanup and `uploadFile` supports no abort signal; after navigating away, `pump()`'s `.finally()` continues shifting queued files and firing new `POST /api/notebooks/[id]/sources/upload` XHRs (and calling `setUploads`/`mutate`) with no visible UI or failure feedback. In addition, `PARALLEL_UPLOADS = 3` (combined with `addUrlSourcesAction`/`addTextSourceAction`) guarantees concurrent source-creation requests in normal single-user usage.
- **Concrete scenario:**
  1. User drops 10 large files and clicks "Back to notebooks" -> 7 remaining files continue uploading sequentially in the background with no progress or error visibility.
  2. Notebook is at `MAX_SOURCES_PER_NOTEBOOK - 1`; user drops 3 files -> 3 concurrent upload POSTs hit `/api/notebooks/[id]/sources/upload` simultaneously. *(Check `src/lib/sources/files.ts` and `src/lib/sources/queries.ts` to confirm the source-count check locks the notebook row or enforces the cap atomically in DB; otherwise concurrent uploads—or combining upload + URL/text add—bypass the limit.)*
- **Confidence:** high (unmount leak) / medium (limit race, needs `files.ts`/`queries.ts` check)

---

### 8. `useSourceChange` runs the success `done()` callback on `notFound` errors, firing contradictory error and success toasts
- **Location:** `src/app/notebooks/[id]/sources/source-dialogs.tsx:62` (callers at `source-dialogs.tsx:137`, `source-dialogs.tsx:189`)
- **What is wrong:** `useSourceChange` calls `done()` both when `!result.ok && result.notFound` (intending to close the dialog) and on success. `NoteDialog` and `RemoveDialog` put `toast.success(...)` inside `done()`.
- **Concrete scenario:** Source X is deleted in another tab; user saves a note on Source X (or confirms Remove) in this tab -> action returns `{ ok: false, error: "This source no longer exists.", notFound: true }` -> user receives `toast.error("This source no longer exists.")` immediately followed by `toast.success("Note saved")` (or `toast.success('Removed "…"')`).
- **Confidence:** high

---

### 9. Unguarded `new URL(link).host` on `safeHref(...)` output can crash `SourceView`
- **Location:** `src/app/notebooks/[id]/sources/source-view.tsx:263` and `src/app/notebooks/[id]/sources/source-view.tsx:276`
- **What is wrong:** `Metadata` computes `link = safeHref(source.finalUrl ?? source.originalUrl ?? "")` (reusing `safeHref` from `@/components/markdown`) and renders `{source.site ?? new URL(link).host}` without a `try/catch`. When `source.site` is `null` (e.g., while `queued`/`failed` or if site extraction failed), any string accepted by `safeHref` that is not a valid absolute URL (such as a relative URL like `/path` if `safeHref` allows Markdown relative links and `finalUrl` stored an unresolved redirect, or a loose protocol match) throws an uncaught `TypeError` during render. Also, if `finalUrl` is `""`, `??` will not fall back to `originalUrl`.
- **Concrete scenario:** A URL source fails or is queued (`source.site === null`) and `finalUrl ?? originalUrl` contains a value `safeHref` permits (e.g., relative path or malformed `http:` string) -> opening the source throws `TypeError: Invalid URL` in `Metadata` and crashes the panel/page. *(Check `safeHref` in `src/components/markdown.tsx` and URL normalization in ingestion/queries.)*
- **Confidence:** medium

---

### 10. `WebsitesTab` hides general validation errors when line errors exist, and pending form submissions close the dialog after switching tabs
- **Location:** `src/app/notebooks/[id]/sources/add-sources-dialog.tsx:216`, `add-sources-dialog.tsx:221`, and `add-sources-dialog.tsx:312`
- **What is wrong:**
  1. In `WebsitesTab`, `setError(perLine.length > 0 ? null : result.error)` discards `result.error` whenever `perLine` is non-empty—even when `addUrlSourcesAction` returned both a general error (e.g., too many URLs) and per-line errors (or if `perLine` has an index not present in `lines`, leaving both `lineErrors` and `error` empty).
  2. Both `WebsitesTab` and `TextTab` call `closeAdd()` unconditionally after `callAction` resolves, even if the user switched to another tab while the request was in flight.
- **Concrete scenario:**
  1. User pastes `MAX_URLS_PER_ADD + 5` URLs with one malformed URL on line 2 -> only "Line 2: …" is shown; the limit error is suppressed.
  2. User submits URLs in Websites tab, immediately switches to Text tab and begins pasting notes -> Websites submission finishes and calls `closeAdd()`, closing the dialog and discarding the text being entered.
- **Confidence:** high
