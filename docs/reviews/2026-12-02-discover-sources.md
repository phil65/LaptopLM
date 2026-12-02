# Review: Discover sources, web search in the add-sources dialog (2026-12-02)

- What: branch `m8-discover-sources`, commit `68f252d` (range `431131f..68f252d`):
  `searchWeb` in `src/lib/ai` (OpenRouter's web plugin, Parallel turbo), the
  mock search, `src/lib/sources/discover.ts` (checks on proposed URLs, limits),
  the server action, the dialog's search UI, `precheckUrl` and the E2E site's
  transport in the guarded fetch, the quotas, the E2E. The fixes follow in the
  next commit.
- Reviewer: Gemini 4 Neon (high), diff with the repository (`--with-repo`),
  focus: SSRF via proposed URLs, prompt injection from search results, cost
  and limits, the client's states; 623 s.
- Triage: Claude (Opus 5.5, the implementer). Each finding was checked against
  the code; each fix has a test that failed before it (checked by running the
  new tests against the first commit's code).

## The live call (provider choice and cost)

One real call on 2026-12-02: `google/gemini-3.5-flash-lite` through OpenRouter
with `plugins: [{ id: "web", engine: "parallel", mode: "turbo", max_results: 10 }]`
and a JSON schema, query "urban heat islands mitigation". 3.0 s, 2,960 prompt
and 748 completion tokens, **$0.003758** (OpenRouter's `usage.cost`: $0.002758
for the tokens, $0.001 for the search). 10 `url_citation` annotations (real
pages: EPA, ScienceDirect, MDPI, Springer, IOPscience, PMC); the model's 8
picks were all among them, with fitting one-line reasons.

Why this engine: OpenRouter's web search docs (2026-12-02) price Parallel
turbo/fast at $0.001 a request (up to 10 results), Exa $0.007, Perplexity's
search $0.005, Firecrawl $0.005 plus $0.0125 a result, and Gemini's native
grounding $0.014 (the models API's `web_search` price). Perplexity Sonar models
($0.005 a request plus tokens) offer no structured outputs on OpenRouter. So a
search costs about $0.004: a guest's 5 a day $0.02, a signed-in user's 30 about
$0.11, both inside their daily budget shares.

## How the findings were handled

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | No timeout on the search: a stalled provider holds the Server Action and the dialog on "Searching the web…" | Fixed: `SEARCH_TIMEOUT_MS` (45 s, `AbortSignal.timeout`) unless the caller passes a signal; test: the search gets a signal. |
| 2 | "Add selected" and a new search race: the add's answer clears the new results (or stamps its errors on them) and closes the dialog mid-search | Fixed: no new search while adding (the input is read-only, the button disabled, `search()` returns). Checked by reading; the add-path is covered by the E2E. |
| 3a | Without OpenRouter (`LANGUAGE_PROVIDER=google`, the default outside production) every try takes the rate and a day's search before `WebSearchUnavailableError`, so a guest ends up told to sign in for a disabled feature | Fixed: `canSearchWeb()` (src/lib/ai) is checked before anything is counted; test: 7 refused tries, then a search still passes at 1 a minute. |
| 3b | `checkBudget` passes with a few cents left, the day's count is taken, then the call's reservation is refused: retries use up the day without a search | Fixed: `takeQuota` returns its row, `releaseQuota` gives it back when the search fails with a LimitError (the budget refused it before it went out); other failures stay counted (the call may have cost). Test: 3 refused searches at 1 a day, then one passes; a provider error stays counted. |
| 4 | The budget's estimate leaves out the web plugin's fee and the results it puts into the prompt; without OpenRouter's `usage.cost` the settlement drops the fee | Fixed in `src/lib/ai/metered.ts`: `webSearchFee` reads the plugin from the call's provider options; the estimate adds $0.001 (and $0.001 per result over 10) and 1,000 input tokens per result (measured about 260); the token-priced fallback settlement adds the fee (OpenRouter's cost already holds it). Tests. |
| 5a | The URL length was checked before the fragment was dropped: a page with a long `#:~:text=` fragment was lost | Fixed: the fragment goes first; test. |
| 5b | Found pages were keyed before their check: an `ftp:` or credentialed duplicate first hid the fetchable one; `pageKey` ignored the port | Fixed: only fetchable found pages enter the map, the key has the port; tests. |

Gemini's note on the rest (checked, agreed): the SSRF guards (`precheckUrl`,
`isLocalName`, the E2E transport allowing loopback for one host and one port
only, `E2E_SITE_PORT` refused with `APP_ENV=production`) and the UI's plain
text rendering hold. Also checked by me:
- A search result's text can steer the model, but only to URLs the search
  returned (its citations), which then pass the same checks; nothing is
  fetched before the user adds it, and then the guarded fetch checks every hop
  and resolved address as for a pasted URL. A hostname resolving to a private
  address is refused there (tested by `sources-edges.e2e.ts` and the guarded
  fetch's tests); proposals don't resolve names.
- The results' titles and reasons are plain React text, cut, without control
  or invisible characters; the result links are http(s) only (checked) with
  `rel="noopener noreferrer nofollow"` and no referrer.
- An example notebook can't search: `requireNotebook` matches the owner only
  (test), and the dialog hides the search for read-only notebooks.

## Gemini's report

Ranked by severity. (SSRF guards — `precheckUrl`, `isLocalName`, `testSiteTransport`, `E2E_SITE_PORT` refused under `APP_ENV=production` — and UI/prompt-injection boundaries look solid.)

### 1. Missing request timeout on `discoverSources` / `searchWeb`
- **Location:** [src/lib/sources/discover.ts:257-269](file:///home/phil65/dev/.laptoplm-worktrees/discover/src/lib/sources/discover.ts#L257-L269), [src/app/actions/sources.ts:116](file:///home/phil65/dev/.laptoplm-worktrees/discover/src/app/actions/sources.ts#L116)
- **What is wrong:** Unlike every other AI call in the codebase (`ANSWER_TIMEOUT_MS`, `SUMMARIZE_TIMEOUT_MS`, etc.), `discoverSources` forwards `abortSignal: deps.abortSignal` without a default timeout, and `discoverSourcesAction` passes no `abortSignal`.
- **Concrete scenario:** OpenRouter or Parallel's search backend stalls while `discoverSourcesAction` is running -> the Server Action hangs indefinitely until a proxy/socket timeout kills it, holding the budget reservation open for `RESERVATION_TTL_MS` (20 minutes) while the dialog remains stuck on `"Searching the web…"` with the submit button disabled and no Clear/cancel control.
- **Confidence:** high

### 2. Race between `addSelected` and starting a new search in `DiscoverSources`
- **Location:** [src/app/notebooks/[id]/sources/discover-sources.tsx:55-74](file:///home/phil65/dev/.laptoplm-worktrees/discover/src/app/notebooks/[id]/sources/discover-sources.tsx#L55-L74), [src/app/notebooks/[id]/sources/discover-sources.tsx:93-127](file:///home/phil65/dev/.laptoplm-worktrees/discover/src/app/notebooks/[id]/sources/discover-sources.tsx#L93-L127), [src/app/notebooks/[id]/sources/discover-sources.tsx:137-154](file:///home/phil65/dev/.laptoplm-worktrees/discover/src/app/notebooks/[id]/sources/discover-sources.tsx#L137-L154)
- **What is wrong:** While `isAdding` is `true`, the search `<Input>` and submit `<Button>` remain enabled and `search()` only guards on `searching` (`if (text.length < 2 || searching) return`), not `isAdding`. Meanwhile, `addSelected()` does not capture or check `latest.current` (or its own generation counter) in either its failure or success path.
- **Concrete scenario:**
  1. User searches `"heat islands"`, selects 2 results, and clicks `Add selected (2)`. While `addUrlSourcesAction` is in flight, they type `"urban forestry"` and press Enter. `search()` increments `latest.current` and starts a new paid search (consuming daily quota). When `addUrlSourcesAction` succeeds, `mounted.current` is still `true`, so `addSelected` calls `clear()` (incrementing `latest.current` and silently discarding the in-flight search's response), clears `query`, and calls `onAdded()` — closing the dialog mid-search.
  2. Same start, except `addUrlSourcesAction` fails (e.g. notebook source limit reached) after the second search has rendered new results -> the `!result.ok` branch runs with no generation check and stamps the previous search's `addError` / `addErrors` onto the new result list.
- **Confidence:** high

### 3. Daily search quota (and rate limit) consumed before availability and budget-reservation checks
- **Location:** [src/lib/sources/discover.ts:233-269](file:///home/phil65/dev/.laptoplm-worktrees/discover/src/lib/sources/discover.ts#L233-L269), [src/lib/ai/index.ts:321-322](file:///home/phil65/dev/.laptoplm-worktrees/discover/src/lib/ai/index.ts#L321-L322)
- **What is wrong:** `discoverSources` runs `admitAiRequest` (`takeRate` + `checkBudget` with `cost = 0`) and commits `takeQuota(userId, "discover", ...)` in its own transaction *before* calling `search(...)`, which is where `searchesWeb(searching)` and `meter.start` (`reserve(estimate)`) actually run.
- **Concrete scenario:**
  1. **Budget near exhaustion:** A guest has `$0.002` left in their daily spend cap (or the global/guests budget has `$0.002` left). `checkBudget` (`cost = 0`) passes because `spent < limit`; `takeQuota` commits 1 of their 5 daily searches; then `reserve` throws `LimitError` because `$0.002 < estimate (~$0.0053)` before any request goes to OpenRouter. Retrying 5 times exhausts their daily search quota with zero searches executed.
  2. **`LANGUAGE_PROVIDER=google` (the default in `src/lib/env.ts:57`):** Each search attempt commits a `rate:discover` event and a `discover` daily quota event before `searchWeb` throws `WebSearchUnavailableError`. After 5 clicks showing `"Web search isn't available here."`, the 6th click tells a guest `"You can search the web for sources 5 times a day. Sign in with GitHub for more."`, prompting them to sign in for a disabled feature.
- **Confidence:** high

### 4. Budget metering omits the web plugin fee and injected search-result tokens in reservations and fallbacks
- **Location:** [src/lib/ai/metered.ts:119-124](file:///home/phil65/dev/.laptoplm-worktrees/discover/src/lib/ai/metered.ts#L119-L124), [src/lib/ai/metered.ts:136-158](file:///home/phil65/dev/.laptoplm-worktrees/discover/src/lib/ai/metered.ts#L136-L158), [src/lib/ai/index.ts:323-330](file:///home/phil65/dev/.laptoplm-worktrees/discover/src/lib/ai/index.ts#L323-L330)
- **What is wrong:** `searchWeb` attaches `providerOptions: { openrouter: { plugins: [webSearchPlugin(maxResults)] } }` (Parallel turbo: `$0.001` per search plus up to 10 web search results injected into the prompt by OpenRouter), but `languageMiddleware` in `src/lib/ai/metered.ts` does not account for the plugin:
  - `estimateLanguageCost` only prices local prompt tokens (~600 tokens) + `maxOutputTokens` (`2048`), reserving `~$0.0053` for `gemini-3.5-flash-lite` while omitting both the `$0.001` plugin fee and the injected search-result input tokens (which can push a single call past `$0.01`, and `failedSettlement` on timeouts/aborts settles only this underestimated value).
  - In `languageSettlement`, when `openRouterCost(metadata)` is `undefined` (`usage.cost` is optional in `@openrouter/ai-sdk-provider`'s response schema, and always absent under `AI_MOCK`), settlement falls back to `tokenCost(...)` and charges `$0` for the web search plugin fee.
- **Concrete scenario:** Remaining daily/user budget is `$0.006`. `reserve` admits the call at `$0.0053`; OpenRouter runs the Parallel search (`$0.001`) + injects ~20k tokens of search results (`$0.006`) + ~2k output tokens (`$0.005`) = `$0.012`, overshooting the budget cap. Separately, if OpenRouter omits `usage.cost` on a response (or under `AI_MOCK`), `languageSettlement` records token cost only and drops the `$0.001` search fee.
- **Confidence:** high

### 5. `pickSources` length check runs before fragment stripping, and invalid `found` entries can shadow valid ones
- **Location:** [src/lib/sources/discover.ts:113-122](file:///home/phil65/dev/.laptoplm-worktrees/discover/src/lib/sources/discover.ts#L113-L122), [src/lib/sources/discover.ts:160-180](file:///home/phil65/dev/.laptoplm-worktrees/discover/src/lib/sources/discover.ts#L160-L180)
- **What is wrong:**
  1. Line 179 checks `url.href.length > MAX_URL_LENGTH` *before* line 180 strips `url.hash = ""`.
  2. Lines 160–164 deduplicate `found` into `pages` by `pageKey` (which ignores scheme, credentials, port, and fragment) *before* running `precheckUrl`, keeping only the first entry. Also, `pageKey` uses `url.hostname` rather than `url.host`, collapsing distinct non-default ports to the same key.
- **Concrete scenario:**
  1. The search engine returns a 120-character URL with a 1,960-character scroll-to-text fragment (`#:~:text=...`). `url.href.length` is 2,080 (> 2,048), so `pickSources` drops it even though the URL it would emit after `url.hash = ""` is only 120 characters.
  2. `found` contains `ftp://example.org/report` (or `https://user@example.org/report`) before `https://example.org/report`; the invalid entry claims the `pageKey` in `pages`, fails `precheckUrl`, and silently drops the valid `https://example.org/report` proposal.
- **Confidence:** high
