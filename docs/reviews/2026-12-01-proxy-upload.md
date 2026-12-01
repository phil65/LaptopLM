# Review: proxy fix for large uploads (2026-12-01)

- What: commit `8fa996e` (the upload route kept out of `proxy.ts`'s matcher,
  because Next buffers bodies for the proxy and cuts them at 10 MB; found in
  task 1.3).
- Reviewer: Gemini 4 Neon (high), diff only.
- Triage: Claude (Opus 5.5).

## How the findings were handled

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | The chunked 25 MB E2E may see a connection reset instead of the 413 | Fixed in the test: a reset while the oversized body is still being sent counts as refused |
| — | Matcher abuse (encodings, dot segments, trailing segments) | No defects found: everything else stays behind the proxy |
| check | Only `POST` exported; origin and session checked before the body is read | Checked: yes |

## Gemini's report

### Findings

1. **`e2e/upload.e2e.ts:188-200` — Early-413 + streamed-body `EPIPE`/`ECONNRESET` race in Node `fetch`** (Confidence: **medium**)
   - **What is wrong:** The chunked-upload test pushes all 25 MB synchronously inside `ReadableStream.start()` (ignoring backpressure) into Node's `fetch` (`undici`) against a server that aborts reading once the body passes 20 MB and returns `413`.
   - **Concrete scenario:** `fetch()` streams chunks 1–21 while chunks 22–25 are still buffered/writing. At ~20 MB the route returns `413` and stops reading the request body; because ~5 MB remain unread on the HTTP/1.1 connection, Node's HTTP server closes/destroys the socket with unread data in the kernel receive buffer, triggering a TCP RST. Whenever the remaining ~5 MB doesn't finish flushing into the loopback socket buffer before that RST arrives (e.g., under CI load or on kernels with smaller socket buffers), `undici` surfaces `EPIPE`/`ECONNRESET` on the write side and rejects `await fetch(...)` (or `await chunked.json()`) with `TypeError: fetch failed` instead of resolving to the `413` response.

---

### Matcher & consistency review

No defects found in `src/proxy.ts` or `src/proxy.test.ts`:
- `STREAMED_BODY` (`/^\/api\/notebooks\/[^/]+\/sources\/upload$/`) and the new matcher branch (`api/notebooks/[^/]+/sources/upload$`, anchored at index 1 inside the top-level negative lookahead) match the exact same pathnames and stay consistent with `signedOutAction`.
- Trailing segments (`/upload/x`, `/uploads`, `/upload.txt`), trailing slashes (`/upload/`), extra/missing/empty segments (`/notebooks/sources/upload`, `/notebooks//sources/upload`, `/notebooks/a/b/sources/upload`), and double leading slashes all fail the lookahead branch and remain behind the proxy (fail-closed).
- Dot segments (`.`, `..`, `%2e%2e`) are normalized by Next.js's WHATWG URL parsing before matcher evaluation (collapsing `/api/notebooks/../sources/upload` to `/api/sources/upload`, which hits the proxy), and `%2f` stays inside the `[id]` segment in App Router without splitting routes.

---

### What I'd check with repo access

1. **Rest of `proxy()` in `src/proxy.ts` (lines 40–65, outside the diff):** Verify `proxy()` does not perform any other work (security headers, rate limiting, session cookie refresh, global CSRF/origin checks) that `/api/notebooks/[id]/sources/upload` would now silently skip.
2. **Upload route (`src/app/api/notebooks/[id]/sources/upload/route.ts`):**
   - Verify `requireApiUser` and `requireSameOrigin` run **before** reading/streaming the request body, so unauthenticated or cross-origin callers cannot stream 20 MB per request into the route.
   - Verify only `POST` is exported (or any other exported handler also calls `requireApiUser` / `requireSameOrigin`), since `config.matcher` cannot restrict exclusions by HTTP method.
   - Verify `requireSameOrigin` behavior: the E2E tests send `POST` with no `Origin` header (`e2e/upload.e2e.ts:184-187`), so it permits absent `Origin` — confirm it still rejects mismatched `Origin` and `Origin: null`.
3. **Routing & `next.config`:** Confirm no static sibling route exists at `/api/notebooks/<literal>/sources/upload` (which `[^/]+` would also exclude) and that `trailingSlash` remains `false` (under `trailingSlash: true`, `/upload/` would not match `upload$` and would still be truncated by the proxy at 10 MB).
