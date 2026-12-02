# Review: M2 milestone, chat with citations (2026-12-02)

- What: M2's range `dab5592..083676e`, in two runs: the server (`src/lib`, the routes)
  and the UI (`src/app/notebooks`, components).
- Reviewer: Gemini 4 Neon (high), diffs without tests.
- Triage and fixes: Claude (Opus 5.5), the implementer of 2.5 and 2.6. Each fix has a
  test that failed before it, except where the table says otherwise.

## How the findings were handled

### Server

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | `data-citations` is written before the answer is stored, and `storeAnswer` returning false (chat cleared, lock overtaken) is ignored: the client takes the citations for "stored" (Save to note, `beforeNewQuestion`) | Fixed: the answer is stored first, then its citations and the finish; not kept, an error instead ("The chat changed while this answer was written…"); a failed store throws and the stream's error follows, with no citations before it. This reverses the order kept in review 2.3 #7, which was right about the writer but not about what the client (since 2.5) reads into the citations. The cleared-chat test now also checks no citations, no finish, an error (failed before) |
| 2 | NUL and lone surrogates in model output reach Postgres (text and jsonb refuse them): the answer is lost | Fixed: text parts are made well-formed and NUL-free before citations are resolved and stored. Test: a model writing `\0` and `\uD800` (failed before with "Something went wrong") |
| 3 | An escaped first group (`\[1][2]`) leaves the whole run unchecked: `[2]` isn't cited, `\[1][99]` keeps `[99]` | Fixed: the escaped group stays text, the groups after it are resolved. Test with three cases (failed before) |

### UI

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | The send guard is cleared only when `busy` changes; a request that fails before a render shows it busy leaves it stuck | Not reproduced: an E2E with the request aborted at once (`route.abort`) sent the next question before the fix too. Fixed anyway, as the mechanism was fragile: the guard is cleared when the request's promise settles. The E2E stays as a regression test |
| 2 | Try again has no guard: a double click sends two requests, the second gets 409 and leaves the first unstoppable | Not reproduced: an E2E double-clicking Try again saw two requests in all (the failed one and one retry) before the fix too: the first click's render removes the button in time. Guarded anyway with the same guard as sending. The E2E stays |
| 3 | The textarea (`field-sizing: content`) grows with a long unbroken paste and pushes the counter and Send out of the card | Fixed: `min-w-0` on the textarea, `grid-cols-1` on its container. E2E: a 420-character URL; Send's right edge was at 1024 px, the card's at 946 (failed before) |
| 4 | After a chip is opened with the keyboard, its card never opens on focus again (the "clicked" flag only clears when a pointer leaves) | Fixed: blur clears it too. E2E: focus, Enter, focus elsewhere, focus again: the card shows (failed before) |
| 5 | A stopped answer's chips stay without passages, with "shows once the answer is complete", and without Save to note until a reload | Fixed: after Stop, the chat asks for the stored conversation (`loadChatAction`, up to three tries over about 4 s) and puts the stopped answer's stored copy, with its citations and passages, in place of the live one (`withStoredAnswer`, unit tests). No E2E: the mock answers in milliseconds, so there's nothing to stop. Checked with a real model instead: the chip was disabled at the stop, enabled with its passage 2.5 s later, and Save to note was there |
| 6 | The scroll-to-end runs on an empty chat too: the top of the summary is scrolled away on a short screen | Fixed: only with messages. E2E on a 390×420 viewport, where the summary and suggestions overflow: scrollTop was not 0 (failed before; at 560 px there was nothing to scroll, so the test checks that it overflows) |
| 7 | A 401 (signed out) shows "Something went wrong", and its unsent question stays on the next send; 403 the same | Fixed: "You're signed out. Sign in again, then try again." for 401, and 401 and 403 count as refused before storing in `beforeNewQuestion`. Unit tests (failed before) |
| 8 | `longestPrefix` can end between the two halves of a surrogate pair, so the highlight's range splits a character | Fixed: a prefix ending on a high surrogate is cut before it. Unit test with 𝑥 and 𝑦, which share theirs: the highlighted text wasn't well-formed before |

## Gemini's report: server

1. **[src/lib/chat/answer.ts:366-373](file:///home/phil65/dev/laptoplm/src/lib/chat/answer.ts#L366-L373) and [src/lib/chat/answer.ts:452-454](file:///home/phil65/dev/laptoplm/src/lib/chat/answer.ts#L452-L454)** (`writeAnswer` writes `data-citations` before `store(...)` and ignores `store(...)` returning `false`)
   - **What is wrong:** `writer.write({ type: "data-citations", data: citations })` runs *before* `await store(...)` (both in the normal path at line 452 and the no-sources path at line 366), and the boolean result of `store(...)` is discarded. The client uses the presence of `data-citations` (`isFinished` in [src/app/notebooks/[id]/chat/messages.ts:48-50](file:///home/phil65/dev/laptoplm/src/app/notebooks/%5Bid%5D/chat/messages.ts#L48-L50)) to decide whether an answer is persisted, saveable (`canSave`), and should be kept across a subsequent error recovery (`beforeNewQuestion`).
   - **Concrete scenario:**
     - **DB error on insert:** The model finishes streaming an answer; line 452 sends `data-citations`; line 453 (`storeAnswer`) throws a database error (e.g., transient connection failure or Postgres rejecting a NUL byte from finding #2). `createUIMessageStream`'s `onError` appends `{ type: "error" }`, but the client's message already has `data-citations`, so `isFinished(last)` is `true`. As a result, `canSave` renders "Save to note" for a message that does not exist in Postgres (clicking it fails with `AnswerNotFoundError`), and sending a new question calls `beforeNewQuestion`, which skips popping the unstored assistant message (`!isFinished(last)` is `false`), leaving a phantom answer in the UI that vanishes on reload.
     - **Fence lost (`store` returns `false`):** If the chat lock expired and was taken over (or the chat was cleared concurrently), `storeAnswer` returns `false` without inserting a row, yet `writeAnswer` still emits `data-citations` and `finish`, telling the client the answer was saved and enabling "Save to note" on a non-existent row.
   - **Confidence:** High

2. **[src/lib/chat/answer.ts:302-306](file:///home/phil65/dev/laptoplm/src/lib/chat/answer.ts#L302-L306) and [src/lib/chat/answer.ts:330-345](file:///home/phil65/dev/laptoplm/src/lib/chat/answer.ts#L330-L345)** (Model output text is not cleaned of NUL bytes or lone surrogates before Postgres persistence)
   - **What is wrong:** Unlike user questions (`answer.ts:103`), search queries (`search/index.ts:61`), and saved notes (`notes/queries.ts:96, 115, 372`), `AnswerParts` accumulates raw `chunk.delta` strings and passes them through `resolveCitations` straight into `storeAnswer` (`chat_message.text` and `chat_message.parts` `jsonb`) without stripping `\0` or calling `.toWellFormed()`. Postgres rejects `\u0000` in both `text` (`22021`) and `jsonb` (`22P05`), and UTF-8 encoding rejects lone surrogates.
   - **Concrete scenario:** A user prompt or prompt-injected source causes the model to include a NUL character (`\u0000`) or lone surrogate in its streamed answer. The entire answer streams to the browser, `writeAnswer` emits `data-citations`, and then `storeAnswer` fails with a Postgres encoding error — dropping the answer, reporting an internal error to Sentry (`deps.report`), and triggering the client desync in finding #1.
   - **Confidence:** High

3. **[src/lib/chat/citations.ts:150-158](file:///home/phil65/dev/laptoplm/src/lib/chat/citations.ts#L150-L158)** (Escaped leading bracket in a citation run skips all subsequent unescaped markers in the same run)
   - **What is wrong:** `CITATION_RUN` matches an entire sequence of adjacent `[n]` groups (e.g., `[1][2]` or `[99][1]`) as one match, and line 151 checks `if (escaped(source, offset + space.length)) return run;` only on the first `[` of the run. If the first group is backslash-escaped, every unescaped citation group immediately following it in the run is skipped instead of being resolved or stripped.
   - **Concrete scenario:** With passages `{1, 2}` available, the model writes `Hello \[1][2] world.` or `Hello \[99][1] world.`. `resolveCitations` matches `[1][2]` (or `[99][1]`) as a single run, sees the leading `\[` is escaped, and returns the entire run untouched with `citations: []` — dropping the real citation `[2]` (or `[1]`) from the answer's stored `citations` (and, for `\[1][99]`, leaving the invalid marker `[99]` in the stored text).
   - **Confidence:** High

## Gemini's report: UI

### 1. `src/app/notebooks/[id]/chat-panel.tsx:117-131` — `sending` ref permanently blocks sending after a fast or batched error
- **Severity:** High | **Confidence:** High
- **What is wrong:** `send()` sets `sending.current = true` and invokes `void sendMessage({ text: question })` without attaching a `.finally()` reset; the ref is only cleared in `useEffect(() => { if (!busy) sending.current = false; }, [busy])`. In `ai`, `AbstractChat.sendMessage` awaits `convertFileListToFileUIParts` before calling `setStatus({ status: "submitted" })`, so status updates happen asynchronously in microtasks. When a request fails before React commits a render with `busy === true` (e.g., browser offline / immediate `fetch` rejection, fast local error response, or an error in `prepareSendMessagesRequest`), React batches `submitted -> error` into a single commit where `busy` stays `false` (`false -> false`). Because `busy` did not change, the `useEffect` never fires and `sending.current` stays `true` indefinitely.
- **Scenario:** User is offline (or `fetch` rejects immediately) and submits a question → `sending.current` becomes `true`, `useChat` transitions `ready -> submitted -> error` before React commits `busy === true` → `useEffect([busy])` does not run → user reconnects (or clicks **Clear chat**, which also keeps `busy === false` and removes the "Try again" button), types a question, and clicks **Send** or presses **Enter** → the Send button appears enabled, but `send()` returns `false` on every attempt until a full page reload.

---

### 2. `src/app/notebooks/[id]/chat-panel.tsx:206-214` — `onRetry` (`regenerate()`) has no concurrency guard, allowing double-clicks to race two requests and leave an unstoppable stream behind a 409 error
- **Severity:** Medium-High | **Confidence:** High
- **What is wrong:** Unlike `send()`, `onRetry` neither checks/sets `sending.current` nor disables the **Try again** button. In `ai`, `AbstractChat.regenerate` is `async` and runs `await this.clearQueueForHistoryChange()` before calling `setStatus({ status: "submitted" })`, so `<AnswerError>` remains mounted and clickable until React commits. A rapid double-click (or clicking **Try again** while submitting a new question or receiving `laptoplm:ask`) launches two concurrent `makeRequest()` calls on the same `Chat` instance.
- **Scenario:** An answer fails and the user double-clicks **Try again** → both clicks invoke `regenerate()` before `status` renders as `"submitted"` → request 1 acquires the notebook's chat lock and starts streaming → request 2 overwrites `chat.activeResponse`, receives HTTP `409` (`"An answer is already being written."`), sets `status = "error"`, and clears `chat.activeResponse` in its `finally` block → the UI shows a 409 error alert while request 1 keeps streaming chunks into `messages` and can no longer be stopped via `stop()`.

---

### 3. `src/app/notebooks/[id]/chat/chat-input.tsx:53,84` — Unconstrained `field-sizing-content` `<textarea>` pushes the source counter and Send/Stop button outside the chat card and mobile viewport
- **Severity:** Medium | **Confidence:** High
- **What is wrong:** The `<textarea>` uses `field-sizing-content flex-1` without `min-w-0`, inside `<form className="flex ...">` inside `<div className="grid gap-1.5 ...">` without `grid-cols-1` (`minmax(0, 1fr)`). With `field-sizing: content`, the textarea's intrinsic `min-content` width expands to the width of the longest unbroken string, stretching the `<form>` past its parent card.
- **Scenario:** On a 375 px mobile viewport (or a 600 px desktop chat column), the user pastes a long URL or unbroken token (~70+ chars on mobile, ~125+ chars on desktop) into the chat box → `<textarea>` expands to fit the token width (e.g., ~472 px, pushing `<form>` to ~607 px inside a 351 px card on 375 px mobile) → the `"N sources"` label and the Send/Stop button overflow past the right edge of the viewport on mobile or into the Studio column on desktop.

---

### 4. `src/app/notebooks/[id]/chat/answer-markdown.tsx:67-99` — `CitationChip` never clears `clicked.current` on `onBlur`, permanently disabling HoverCard preview after keyboard activation
- **Severity:** Medium | **Confidence:** High
- **What is wrong:** `CitationChip` sets `clicked.current = true` in `onClick` and gates `HoverCard`'s `onOpenChange` on `next && !clicked.current`, resetting `clicked.current = false` only in `onPointerLeave`. Radix `HoverCardTrigger` opens on `onFocus` and closes on `onBlur`. When activated with the keyboard (no pointer interaction), `onPointerLeave` never runs.
- **Scenario:** A keyboard user tabs to citation chip `[1]` (card opens on focus), presses **Enter** or **Space** to open the cited source (`clicked.current` becomes `true`), tabs away (`onBlur`), and later tabs back to `[1]` → `clicked.current` is still `true`, so `onOpenChange(true)` evaluates `true && !true` and stays closed permanently for keyboard focus (and even on a subsequent mouse hover until the pointer enters, leaves, and enters again).

---

### 5. `src/app/notebooks/[id]/chat/messages.ts:57-73` & `src/app/notebooks/[id]/chat/answer-markdown.tsx:78-118` — Stopped answers leave citation chips permanently disabled with misleading streaming copy (and no Save to note) until reload
- **Severity:** Medium | **Confidence:** High
- **What is wrong:** When the user clicks **Stop** mid-stream, the server resolves citations and saves the stopped answer with its `citations` (including passage text) to the database (`src/lib/chat/answer.ts:442-446`), and `loadChat` hydrates them as `data-citations`. In the live session, however, aborting the HTTP stream prevents `data-citations` from arriving. `chipCitations()` falls back to search tool outputs with `passage: null`, and `CitationChip` does not distinguish a stopped answer from one still streaming.
- **Scenario:** An answer streams `"Plates move [1]."` and the user clicks **Stop** → `writing` becomes `false`, yet chip `[1]` stays `aria-disabled="true"`, clicking it does nothing, hovering it displays `"The passage shows once the answer is complete."` forever even though generation has stopped, and **Save to note** is not shown — whereas reloading the page makes the exact same stopped answer's chips clickable with passages and enables **Save to note**.

---

### 6. `src/app/notebooks/[id]/chat-panel.tsx:108-113` — Auto-scroll `useLayoutEffect` jumps to the bottom on an empty chat, hiding the top of the notebook summary
- **Severity:** Low-Medium | **Confidence:** High
- **What is wrong:** `pinned` starts as `true`, and `useLayoutEffect` unconditionally sets `element.scrollTop = element.scrollHeight` on mount and whenever `messages` changes — even when `messages.length === 0`.
- **Scenario:** User opens a notebook with no messages yet (or clicks **Clear chat**) whose summary plus suggested questions exceed the chat pane height (common on mobile where the panel is `max-h-[85dvh]` or on shorter desktop screens) → the pane immediately scrolls to the bottom of the suggested questions, scrolling the start of the notebook summary out of view.

---

### 7. `src/app/notebooks/[id]/chat/messages.ts:128,159-177` — HTTP 401 (expired session) displays a generic retry error and strands the unsent question on the next send
- **Severity:** Low-Medium | **Confidence:** High
- **What is wrong:** `requireApiUser()` (`src/lib/auth/session.ts:38`) responds with HTTP `401` and `{ error: "unauthorized" }` (no `message` field). `chatErrorText()` has no `401` handling and falls back to `"Something went wrong. Try again."`, and `REFUSED` (`new Set([400, 404, 409, 413])`) omits `401` and `403`, even though the route rejects both before storing the question.
- **Scenario:** User's session expires and they submit `Q1` → route returns `401` without storing `Q1` → UI displays `"Something went wrong. Try again."` instead of telling them they are signed out (and **Try again** repeats the 401) → if they sign in via another tab and submit `Q2`, `beforeNewQuestion()` fails to drop the unstored `Q1`, leaving it stranded in the conversation until reload.

---

### 8. `src/app/notebooks/[id]/sources/passage.ts:136-156` — `longestPrefix` slices UTF-16 code units and can split a surrogate pair in the highlight `Range`
- **Severity:** Low | **Confidence:** High
- **What is wrong:** `keyOf()` indexes every UTF-16 code unit of `\p{L}|\p{N}|\p{M}` characters (including 2-unit surrogate pairs such as mathematical symbols or CJK Extension B), and `longestPrefix()` binary-searches with `needle.slice(0, middle)` at arbitrary UTF-16 offsets without aligning to code-point boundaries.
- **Scenario:** A source contains `… <30+ chars> … 𝑥` (`\uD835\uDC65`) while the cited passage (modified after re-indexing) contains `… <30+ chars> … 𝑦` (`\uD835\uDC66`), sharing the high surrogate `\uD835` → `longestPrefix` matches through the lone high surrogate → `findPassage` sets `end.offset` between `\uD835` and `\uDC65`, creating a DOM `Range` that ends mid-surrogate pair.
