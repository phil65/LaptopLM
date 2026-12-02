# Review: the five GitHub issues (2026-12-02)

- What: branch `fix-github-issues`, range `96dbe98..123dc3f`, one commit per
  issue: #1 short static pages (`url.ts`), #2 the 404 after removing a source,
  #3 the presentation's arrows, #4 toasts and the audio bar, #5 five small UI
  items. The fixes below follow in the next commit.
- Reviewer: Gemini 4 Neon (high), diff with the repository (`--with-repo`),
  focus: the client-rendering heuristic (false positives and negatives, cost
  on hostile HTML), the removal's order, the note editor's in-place rename,
  the fullscreen controls, the search's Clear.
- Triage: Claude (Opus 5.5, the implementer). Each finding checked against the
  code; the url.ts fixes have tests that fail on the reviewed code (run against
  it).

## Outcomes

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | `outermost()` calls `closest()` per removed element: O(elements × depth) on hostile HTML | Fixed: one walk over the body that skips removed subtrees (`ownText`). Gemini's page (490 levels, 98,000 removed elements) takes 73 ms in it. |
| 2 | Spaces between removed elements count as text: 105 inline scripts make a "Loading…" shell look like a page | Fixed by the same walk (the text outside removed elements is measured, not a difference); test with 120 `self.__next_f.push` scripts. |
| 3 | A root with a loading line, or a bot check with over 100 characters and no `<noscript>`, is kept as a source | Fixed in part: an app root with at most 100 characters counts as a shell, and a short page answered with HTTP 202 (AWS WAF's answer) needs JavaScript whatever its HTML; tests for both. Left: a challenge page with more than 100 characters of its own, scripts, no app root, no `<noscript>` asking for JavaScript and a 200. Cloudflare's challenge has such a `<noscript>`; catching the rest would need per-vendor markers, and the short static pages are what issue #1 is about. |
| 4 | A short static page with a `<noscript>` mentioning JavaScript (an optional widget) is refused | Rejected: the issue's plan names the `<noscript>` hint as a sign, the page is under 500 characters of article text anyway, and keeping such pages would keep shells whose only text is the menu. |
| 5 | Fullscreen controls: outline buttons faint over light slides in dark mode, invisible on touch screens, the full-width bar swallows clicks on the slide's bottom strip | Fixed: `secondary` (opaque) in fullscreen; the bar is only as wide as its buttons; it hides only with a fine pointer (`pointer-fine:`), on touch screens it stays. The E2E checks it shows with the focus in it and hides without. |
| 6 | Removal closes the view before the reload: the list shows the removed row until it returns; a poll between the delete and the action's answer still reloads the view (404) | Fixed: the removed source leaves the list's cache at once (`withoutSource`, then a revalidation), and the view no longer reloads a source the list dropped: it shows it gone (`dropped`). Test for `withoutSource`; the E2E's no-404 check passes. |
| 7 | Toggling fullscreen drops the focus to the page (the toggle moves between two parents) | Fixed: after the change the focus goes to the toggle where it is now, when it fell to the page; the E2E checks both directions. |
| 8 | `renaming` can stay set when the menu is opened again within its 100 ms close animation | Fixed: opening the menu resets it. |

## Gemini's report

### Findings

#### 1. `src/lib/ingest/extract/url.ts:221-225` (and `:245-248`, `:421`) — `O(elements × depth)` CPU blow-up in `outermost()` on hostile HTML, run on every page
- **What is wrong:** `clientRendered(document)` runs unconditionally at line 421 (before Readability, even for long pages that ignore `result.clientRendered`). Inside it, `outermost(body, REMOVED)` calls `element.parentElement?.closest(REMOVED)` for every matching element, re-walking up to `MAX_DEPTH` (500) ancestors against the 16-tag selector per element.
- **Concrete scenario:** A ~1.6 MB HTML page with `<script>1</script>` and 490 nested `<div>`s containing 99,000 `<button>x</button>` elements (within `MAX_ELEMENTS = 100_000`, `MAX_DEPTH = 500`, and `MAX_TAGS = 400_000`) parses in ~260 ms in `linkedom` but spends ~8.8 s inside `outermost()` alone before Readability even starts. A single top-down walk skipping tags in a `REMOVED` `Set` computes the same thing in `O(N)` without visiting removed subtrees.
- **Confidence:** High.

#### 2. `src/lib/ingest/extract/url.ts:245-249` — Whitespace inflation in `collapsedLength(body.textContent) - hidden` causes false negatives on script-heavy shells
- **What is wrong:** `collapsedLength(body.textContent)` keeps one separating space between every pair of whitespace-separated non-empty `REMOVED` elements (e.g., inline `<script>…</script>\n<script>…</script>`), whereas `hidden` sums each element's trimmed `collapsedLength(element.textContent)` without those inter-element spaces. Every non-empty removed element separated by whitespace inflates the difference by +1 character of phantom "visible" text.
- **Concrete scenario:** An SPA/RSC shell (e.g., Next.js App Router, which has no `#__next` element) with `<p>Loading…</p>` and 105 newline-separated inline `<script>self.__next_f.push([1,"x"])</script>` tags in `<body>` (and no `<noscript>`): `collapsedLength(body.textContent) - hidden` evaluates to `112 > 100` (`SHELL_TEXT_CHARS`), so `clientRendered` returns `false`, and `extractHtml` accepts `"Loading…"` (8 chars) as a valid ingested source instead of failing with `NEEDS_JAVASCRIPT`.
- **Confidence:** High.

#### 3. `src/lib/ingest/extract/url.ts:239-249` (and `:502-507`) — Bot-check interstitials and SPA shells with >100 chars of chrome or non-empty mount nodes are now accepted as valid sources
- **What is wrong:** Previously, anything under `MIN_TEXT_CHARS` (500) failed with `NEEDS_JAVASCRIPT`. Now, pages under 500 chars are accepted whenever `clientRendered` is `false`. Two common failure modes bypass `clientRendered`:
  1. `emptyRoot` requires `collapsedLength(element.textContent) === 0`, so any placeholder inside `#root`/`#app`/`#__next` (e.g., `<div id="root"><p>Loading…</p></div>`) makes `emptyRoot` `false`.
  2. Any bot-check / WAF interstitial (e.g., Cloudflare "Just a moment… Checking if the site connection is secure… Ray ID…" or HTTP 202 verification copy) or SPA shell with >100 chars of visible header/footer/challenge text and no `<noscript>` containing the English word `"javascript"` fails the `<= 100` check.
- **Concrete scenario:** Fetching a Cloudflare/WAF challenge page (`<script src="/cdn-cgi/..."></script>` + ~160–200 chars of verification copy, no English `"javascript"` `<noscript>`) or an SPA with a 120-char nav bar and `<div id="root">Loading…</div>` produces `clientRendered: false`, `textLength` ~160–200, and `extractHtml` resolves successfully, ingesting the challenge/loading page as a source.
- **Confidence:** High.

#### 4. `src/lib/ingest/extract/url.ts:231-234` — Short static pages with any `<noscript>` mentioning "JavaScript" are falsely rejected
- **What is wrong:** `asksForScript` returns `true` immediately for any `<noscript>` matching `/javascript/i`, without checking whether the page has substantial static content of its own (or even any executable `<script>` tags).
- **Concrete scenario:** A short static notice/documentation page (e.g., 250 chars of real text, `< MIN_TEXT_CHARS = 500`) that includes a progressive-enhancement `<noscript>` for an optional widget such as Disqus comments, search, or interactive charts (`<noscript>You need JavaScript for interactive charts.</noscript>`). `clientRendered` returns `true` and `extractHtml` throws `NEEDS_JAVASCRIPT`, rejecting a valid static page.
- **Confidence:** High.

#### 5. `src/app/notebooks/[id]/studio/viewers/presentation.tsx:155-192, 224-230` — Fullscreen controls are nearly invisible in dark mode over light slides, unreachable on touch devices, and block slide clicks along the bottom edge
- **What is wrong:**
  1. Changing `previous`, `next`, and `fullscreenToggle` from `variant="secondary"` (opaque `bg-secondary`) to `variant="outline"` (`dark:bg-input/30` ≈ 4.5% translucent white background with near-white `text-foreground` icons, see `src/components/ui/button.tsx:12-13` and `src/app/globals.css:103`) leaves the fullscreen controls with near-white icons on a ~4.5% translucent fill. Over typical white/light presentation slide PNGs in dark mode, the buttons become unreadable even when hovered.
  2. The fullscreen overlay `<div className="absolute inset-x-0 bottom-0 ... opacity-0 ... focus-within:opacity-100 hover:opacity-100">` has no hover trigger on touch devices, so controls stay invisible (`opacity-0`) with no visible way to go back or exit fullscreen; meanwhile its full-width `inset-x-0` box sits over the slide `<button>`, swallowing slide-advance clicks across the entire bottom ~60 px strip (or letting touch users accidentally tap invisible buttons).
- **Concrete scenario:** (a) Dark mode user enters fullscreen on a white-background slide and hovers the bottom edge: the outline buttons blend into the white slide. (b) Tablet/phone user enters fullscreen: no controls are visible, and tapping near the bottom edge either does nothing (hits the empty part of the `inset-x-0` div) or activates an invisible button.
- **Confidence:** High.

#### 6. `src/app/notebooks/[id]/sources/source-dialogs.tsx:199` and `src/app/notebooks/[id]/sources/data.ts:69-72` — Premature close before `refresh()` flashes stale deleted rows and still races with polling
- **What is wrong:** `RemoveDialog` unconditionally passes `leaves: true` to `settleChange`, which calls `close()` synchronously and then awaits `refresh()` (`mutate()`):
  1. When removing from `SourceView`, `close()` unmounts `SourceView` and mounts `SourceList` *before* `mutate()` completes, rendering the stale SWR cache that still includes the removed source for the duration of the network request (and delaying the `"Removed …"` toast until after the list has already appeared).
  2. When removing from `SourceList` (`src/app/notebooks/[id]/sources/source-list.tsx:297`, where `onRemoved` is `undefined` and no `SourceView` is open), `leaves: true` still closes the confirmation dialog before `mutate()` finishes, leaving the deleted row sitting in the list and interactive until the refresh returns.
  3. Because `close()` only schedules `setOpen(null)` (and doesn't guard `source-view.tsx:85-89` against `version` becoming `null`), if another source/note is pending (polling every 2 s) and a poll lands after `removeSourceAction` deletes the row on the server but before the action resolves on the client, `SourceView` is still mounted and still triggers a 404 `GET /api/sources/<id>`.
- **Concrete scenario:** User removes a source from `SourceView` on a non-instant network (e.g., 300 ms RTT): the view immediately switches back to `SourceList` still showing the removed source; clicking it reopens `SourceView` and requests `GET /api/sources/<id>` (404). Or user removes a source from `SourceList`: the alert dialog closes immediately while the source stays in the list and can be clicked/removed again.
- **Confidence:** High.

#### 7. `src/app/notebooks/[id]/studio/viewers/presentation.tsx:224-247` — Toggling fullscreen drops keyboard focus
- **What is wrong:** `fullscreenToggle` is conditionally mounted in two different parents (`{fullscreen && ...}` inside `<figure>` at line 228 vs `{!fullscreen && fullscreenToggle}` in the toolbar at line 247). Toggling fullscreen unmounts the focused button and mounts a new button elsewhere, dropping focus to `document.body`.
- **Concrete scenario:** Keyboard user focuses the inline `Fullscreen` button and presses Enter: focus is lost to `document.body` (and the fullscreen control bar doesn't show via `focus-within`). When they later activate `Exit fullscreen`, focus again drops to `document.body` instead of returning to `Fullscreen`, so `ArrowLeft`/`ArrowRight` navigation stops working until the user tabs back into the viewer.
- **Confidence:** High.

#### 8. `src/app/notebooks/[id]/sources/note-view.tsx:236, 256-275` — `renaming` ref can stay stuck `true` across menu close/re-open during exit animation
- **What is wrong:** `DropdownMenuContent` has a 100 ms exit animation (`duration-100 data-closed:animate-out` in `src/components/ui/dropdown-menu.tsx:39`), so Radix `Presence` keeps `FocusScope` mounted until the animation ends and only then fires `onCloseAutoFocus`. `renaming.current` is only reset inside `onCloseAutoFocus`, never on `onOpenChange`.
- **Concrete scenario:** User opens the note menu, clicks `Rename` (`renaming.current = true`), and re-opens the menu within 100 ms before the exit animation finishes: `Presence` cancels unmount so `onCloseAutoFocus` never runs and `renaming.current` remains `true`. When the user then presses `Escape` or clicks `Delete`, `onCloseAutoFocus` sees stale `renaming.current === true`, prevents default, and moves focus into the title input (competing with the Delete confirmation dialog's focus). Similarly, clicking outside into the note body during that 100 ms window has focus yanked back to the title input when the animation ends, and `event.preventDefault()` skips Radix's `onCloseAutoFocus` cleanup that resets `hasInteractedOutsideRef`.
- **Confidence:** High.
