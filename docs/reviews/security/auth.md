# M7 security review: AUTH (authentication, sessions, authorization)

Reviewer: Claude Opus 5.5 (subagent), 2026-12-02. Code: `/home/phil65/dev/.laptoplm-worktrees/security` at `01b986b` (not changed).
Method: read every route handler, server action, page and the queries they call; read Better Auth 1.7.29's
anonymous plugin, OAuth state, origin check, rate limiter and router in `node_modules`; then black-box
tests against a local `next build` + `next start` (AI_MOCK=1, own database on the dev Postgres, port 3961,
`X-Forwarded-For` set as Caddy does). Scripts and logs: `scratchpad/security/auth/` (`blackbox.ts` +
`blackbox.log`, `ba.ts` + `ba.log`, `variants.ts`, `bigbody.ts`, `name.ts`, `amplify.ts`, `copyload.ts`,
`orphan.ts`, `rl.ts`, `concurrent.ts`, `img.ts`, `proxybody.ts`). Production was only read: GET pages and
three POSTs that are refused before any write (origin checks). The local server, its database and the
app copy were removed afterwards.

## Summary

Authorization holds. All 19 server actions, the handlers in all 14 route files and both pages check the session and the
owner: a second guest got 404 (or `ok:false`) on every read and write of the first guest's notebook,
sources, notes, chat, studio outputs and files. The answer for "someone else's" is byte-identical to
"missing". Examples can be read and not written. Copies are owner-checked. CSRF is refused on route
handlers, server actions and Better Auth. Login CSRF and OAuth state are bound to the browser. Nobody
can sign in as or act as `laptoplm-examples`. There are no open redirects. 281 existing auth, access,
example, proxy and file tests pass.

The weak points are availability and cost, all reachable through Better Auth's catch-all route or
missing rate limits:

| ID | Severity | Finding |
| --- | --- | --- |
| AUTH-1 | high | A guest stores a 100 MB `name` through Better Auth's `/update-user`. After that, every small request of that guest loads it: 8 GETs took the app from 0.8 to 2.5 GB RSS. The container limit is 1 GB. |
| AUTH-2 | high | No request body cap anywhere. `/api/auth/*` parses the whole body before the session check: 6 unauthenticated 100 MB POSTs took the app to 1.65 GB. Proxied routes buffer 10 MB each with a forged cookie. |
| AUTH-3 | medium | One IPv4 address may mint 5 guests an hour × $1 share each = the whole $5 daily budget. On IPv6 each /64 is its own bucket, and production has an AAAA record. |
| AUTH-4 | medium | "Make a copy" has no rate limit and no budget. One guest looping delete+copy wrote 640 MB of WAL in 20 s and adds about 20 MB per kept copy. |
| AUTH-5 | low | Better Auth endpoints the app never uses are live. `/delete-anonymous-user` leaves stored files nothing names. Any `/api/auth/<path>`, even a 404, writes a rate-limit row keyed by that path. |
| AUTH-6 | low | The session cookie is `__Secure-`, not `__Host-`, so any `*.phil65.cloud` host can set it (cookie tossing). No HSTS. |

Counts: critical 0, high 2, medium 2, low 2, info 6.

AUTH-1, AUTH-2 and AUTH-5 share one small fix: an allowlist and a body cap in front of Better Auth
(`src/app/api/auth/[...all]/route.ts`), plus a body cap in Caddy.

---

## AUTH-1: unbounded user name through `/update-user`: one stored row, then cheap requests exhaust memory (high)

- **Where:** `src/lib/auth/server.ts:33-87`: Better Auth's default endpoints are all on, and nothing
  limits `name`. `src/app/api/auth/[...all]/route.ts:8` passes every request through. The name is
  loaded with every session (`src/lib/auth/session.ts:18-23`) and goes into every page as a client
  prop (`src/app/page.tsx:61`, `src/app/notebooks/[id]/page.tsx:101`). App `mem_limit: 1g`
  (`compose.yml:98`).
- **Scenario:**
  1. A guest (one click) sends `POST /api/auth/update-user {"name": "<100 MB of random text>"}`. Better
     Auth accepts any length; the app has no UI for it, but the endpoint is live.
  2. From then on, every request with that cookie makes the app read the 100 MB row from Postgres and
     hold it, several copies over. A page also ships it to the browser.
  3. A handful of concurrent tiny GETs from that guest exceed the container's 1 GB, and the app is
     OOM-killed. The row stays (sign-out doesn't remove it), so the guest can repeat at no cost.
  4. Each such guest also adds 100 MB to the database. At 5 guests an hour per IP that is 500 MB an
     hour of disk.
- **Evidence:** local server.
  - `name.ts`: `update-user` with a 5 MB and with a 100 MB random name answered 200, and
    `length(name) = 104857533` was stored. The home page for the 5 MB guest was 5,274,131 bytes.
  - `amplify.ts`: after storing 100 MB, 8 concurrent `GET /api/notebooks/<uuid>/sources` of about 200
    bytes each (404s) took the app from 790 MB to 2,547 MB RSS within 4.5 s.
- **Fix:** refuse `/update-user` (the app never calls it) with an allowlist in the auth route; see
  AUTH-5 for the list. A body cap on `/api/auth/*` (AUTH-2) bounds it as well. If names should ever be
  editable, add a `databaseHooks.user.update.before` that caps `name` (for example 100 characters).

## AUTH-2: no request body size limit; Better Auth parses bodies before the session check (high)

- **Where:**
  - `Caddyfile.laptoplm:4-7`: no `request_body max_size`.
  - `src/proxy.ts:71`: the matcher leaves `/api/auth` out, so Next's 10 MB proxy buffer cap doesn't
    apply there.
  - `src/app/api/auth/[...all]/route.ts:8`: Better Auth's router calls `request.json()` before an
    endpoint's `sessionMiddleware` runs (`better-call/dist/router.mjs:63`).
  - `compose.yml:98`: `mem_limit: 1g`.
- **Scenario:**
  - Anyone, without an account, sends a few concurrent large JSON POSTs to `/api/auth/update-user` (or
    `/sign-out`, `/get-access-token`; the default rate limit allows 100 per 10 s per path). Each body is
    read and parsed in memory before the 401.
  - Five or six requests of 100 MB put the app over its 1 GB limit. It is OOM-killed and restarts
    (`restart: unless-stopped`), and the attacker repeats.
  - Secondary: every route the proxy runs on buffers up to 10 MB per request
    (`proxyClientMaxBodySize`), also with a forged cookie, which only needs to exist for the proxy.
- **Evidence:** local `next start` on Bun.
  - `bigbody.ts`: one unauthenticated 50 MB POST got its 401 after 258 ms, with RSS 207 to 368 MB.
  - 6 concurrent 100 MB POSTs all got 401, with RSS peaking at 1,650 MB.
  - `proxybody.ts`: 30 × 10 MB POSTs to `/api/notebooks/<uuid>/chat` with a forged cookie got 401,
    with RSS 235 to 505 MB.
  - The app's own JSON routes already cap their bodies (64 KB / 16 KB, `readJson`), and uploads check
    `Content-Length` before reading. Only these two paths don't.
  - Production wasn't loaded. That Caddy passes large bodies is from the Caddyfile and Caddy's default
    (no limit).
- **Fix:**
  - In Caddy:
    `request_body /api/auth/* { max_size 16KB }` and `request_body { max_size 52MB }`. 52 MB covers
    `USER_MAX_UPLOAD_MB` 50 plus the multipart overhead.
  - Belt and braces in the auth route: refuse `content-length > 16 KiB`, and read a body without a
    `Content-Length` with the same capped reader the chat route uses before handing a new `Request` to
    Better Auth.
  - In `next.config.ts`: `experimental.proxyClientMaxBodySize: "1mb"` (the chat, report and studio
    bodies are ≤ 64 KB; uploads bypass the proxy).

## AUTH-3: the per-IP guest limit lets one visitor spend the whole daily budget (medium)

- **Where:**
  - `src/lib/auth/server.ts:50-51,64`: `/sign-in/anonymous` gets 5 per hour, per IPv4 or per IPv6 /64.
  - `src/lib/env.ts:28,149,153`: `GUEST_SIGNINS_PER_HOUR=5`, `DAILY_BUDGET_USD=5`,
    `GUEST_DAILY_SPEND_USD=1`.
- **Scenario:**
  - The spec makes the IP limit the control against minting guests to escape per-user quotas. With the
    defaults, one IPv4 address may hold 5 guests × $1 share = $5 per hour, which is the whole day's
    budget.
  - A single visitor can therefore turn the AI features off for everyone ("the demo's daily budget is
    used up") until UTC midnight. The hiring panel would see that during the review window.
  - On IPv6 (production answers on `2a02:4780:7e:80c3::1`), each /64 is a fresh bucket. A free tunnel
    broker /48 holds 65,536 of them, so guests become effectively unlimited. Every guest also gets its
    own quotas: 3 notebooks, 3 audio overviews, 2 videos, 3 infographics a day. That feeds AUTH-4's disk
    growth.
  - The global budget still caps money at $5/day; what breaks is availability. The production `.env`
    may override the defaults (not visible to me).
- **Evidence:** local, `ba.ts`, `variants.ts`.
  - The limit itself is sound: 8 tries from one IPv4 produced 5 guests, then 429.
  - Path variants (`/sign-in/anonymous/`, `//`, `./`, `x/../`, `?x=1`) share the bucket because Next
    normalizes them. `%61nonymous`, `Anonymous` and `;x` are 404s.
  - 4 different /64s × 5 tries produced 20 guests.
- **Fix (smallest):**
  - Cap all guests together. One more sum in `refusal()` (`src/lib/usage/budget.ts`) over usage of
    anonymous users, against `GUESTS_DAILY_SPEND_USD` (for example 60% of the budget). A guest flood
    then leaves the rest to GitHub sign-ins.
  - Make IPv6 buckets coarser (`ipv6Subnet: 56`, a typical home delegation; 48 risks lumping a
    carrier's customers together).
  - Optionally use a daily window instead of an hourly one.

## AUTH-4: "Make a copy" has no rate limit or budget: one guest can load the database without end (medium)

- **Where:** `src/app/actions/notebooks.ts:81-97` → `src/lib/notebooks/copy.ts:62-71`. Only the
  notebook quota (3 for guests) is checked. There is no `takeQuota`/`admitAiRequest`, and the spec
  counts copies as free ("no model calls").
- **Scenario:**
  - A guest copies the largest example (the EU AI Act one; several hundred-page PDFs, on the order of
    700+ chunks with 768-dim embeddings). They delete the copy and copy again in a loop, as fast as the
    server answers, from one session. Several sessions or tabs multiply it.
  - Each cycle writes every chunk row with its vector, the tsvector and the index entries, then deletes
    them (dead tuples, WAL, autovacuum). The database on the owner's server, shared with other services,
    slows down for everyone.
  - Kept copies grow the disk: 3 per guest × about 20 MB. At AUTH-3's 5 guests an hour per IP that is
    about 300 MB an hour per IPv4, and unbounded over IPv6.
- **Evidence:** local, `copyload.ts`. Synthetic example: 17 sources, 748 chunks, about 2 M characters.
  - 3 copies took 6.0 s: database +60.4 MB, WAL +185 MB. The 4th copy was refused at the guest cap.
  - Then one guest, sequentially, ran delete+copy for 20 s: 20 cycles, about 750 chunk rows written per
    second and 640 MB of WAL (32 MB/s).
- **Fix:** inside `copyNotebook`'s transaction, add
  `takeQuota(userId, "copy", { max, windowMs: DAY_MS, message })`, for example 5 a day for guests and 20
  for signed-in users (two settings). Optionally add `admitAiRequest`'s per-minute rate as well.

## AUTH-5: unused Better Auth endpoints are live; any auth path writes a rate-limit row (low)

- **Where:** `src/lib/auth/server.ts:33-87` (no `disabledPaths`) and
  `src/app/api/auth/[...all]/route.ts:8`. The UI only calls `/sign-in/anonymous`, `/sign-in/social` and
  `/sign-out`, and GitHub calls back to `/callback/github`. The server reads the session through
  `auth.api.getSession`, not over HTTP.
- **Scenario:**
  - `POST /api/auth/delete-anonymous-user` (the anonymous plugin's default) deletes the guest. The rows
    cascade, but the stored files stay with nothing naming them (only app code removes files), so a
    later cleanup can't find them either.
  - Also reachable: `/update-user` (AUTH-1), `/list-sessions` and `/get-session` (the session token in
    JSON, readable by any script on the page), `/get-access-token` and `/refresh-token`, `/link-social`,
    `/unlink-account`, `/list-accounts`, `/revoke-session(s)`.
  - Because the rate limiter runs before routing, every request to `/api/auth/<anything>` writes a
    `rate_limit` row keyed by IP and path, also for 404s. Rows live at least an hour. That turns a plain
    flood into database writes of attacker-chosen keys (about 2.7 KB max per row because of the btree).
- **Evidence:**
  - `orphan.ts`: a guest uploaded a PNG (201) and called `delete-anonymous-user` (200). The file
    `387adb99-….png` was still on disk with 0 sources naming it.
  - `rl.ts`: 200 unauthenticated GETs to random `/api/auth/<2 KB path>` answered 404 and added 200
    `rate_limit` rows.
  - `ba.ts`: `get-session` and `list-sessions` return the token. Email sign-in and sign-up,
    `delete-user` and `change-email` are already off.
- **Fix:** one allowlist in `src/app/api/auth/[...all]/route.ts`, checked before calling
  `getAuth().handler`. Allow `/sign-in/anonymous`, `/sign-in/social`, `/callback/github`, `/sign-out`,
  `/get-session` (the React client may refresh its session atom), `/error` and `/ok`; everything else
  gets 404. Next already normalizes the path, as shown in AUTH-3. Together with the body cap from AUTH-2
  this closes AUTH-1 and AUTH-5. Alternative: Better Auth's `disabledPaths`, which is a deny list and
  doesn't stop the rate-limit rows for unknown paths.

## AUTH-6: session cookie scope and HSTS (low)

- **Where:** Better Auth's default cookie in production is `__Secure-better-auth.session_token`
  (HttpOnly, SameSite=Lax, Secure, 7 days). The live site sends no `Strict-Transport-Security`; HTTP
  answers 308 to HTTPS.
- **Scenario:**
  - `__Secure-` doesn't forbid `Domain=`, so any host under `phil65.cloud` (the wildcard DNS covers the
    owner's other services) that is compromised or has an XSS can set a session cookie for LaptopLM.
  - It can plant the attacker's own guest session (cookie tossing / login CSRF). The victim's uploads,
    chats and notes then land in a notebook the attacker reads.
  - Without HSTS, a first visit over plain HTTP on a hostile network can be served a fake page. The
    Secure cookie itself doesn't leak.
  - Precondition for the first: control of a sibling subdomain. Hence low.
- **Evidence:**
  - Local `Set-Cookie`: `better-auth.session_token=…; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax`.
    Secure and the prefix are added with an https `BETTER_AUTH_URL`.
  - Production is confirmed to use `https://laptoplm.phil65.cloud`: a POST with that Origin reached the
    session check (401), a foreign Origin got 403.
  - `curl -I` of production shows no HSTS.
- **Fix:**
  - Use a `__Host-` session cookie: Better Auth `advanced.cookies.session_token.name` with the
    `__Host-` prefix, keeping Path=/ and no Domain. Check that `getSessionCookie` in `proxy.ts` is given
    the same name.
  - Add `header Strict-Transport-Security "max-age=31536000"` in the Caddy site block.

## Info

- **I-1:** an example's failed source or studio output is readable by its ID. `GET /api/sources/<id>`
  (`src/lib/sources/queries.ts:224`) and `getStudioOutput` (`src/lib/studio-outputs/queries.ts:286`)
  don't apply the visitor filter that the lists apply. The IDs aren't listed to visitors, so this is
  cosmetic.
- **I-2:** another user's notebook page answers HTTP 200 with the not-found UI and `noindex`, a PPR
  shell. The body carries none of the notebook (checked: no title, sources or chat in the HTML). The
  API routes answer 404.
- **I-3:** GitHub OAuth tokens are stored in plaintext in `account` (Better Auth's
  `account.encryptOAuthTokens` is off by default). Their scopes are `read:user user:email`. Turn it on,
  or drop the tokens: the app never uses them.
- **I-4:** the app container also sits on `rustrak_default` (`compose.yml:95-97`). Any container on
  that network can reach port 3000 directly and set its own `X-Forwarded-For`, which bypasses the guest
  limit. That only matters if such a container is compromised.
- **I-5:** `X-Powered-By: Next.js` is sent (`poweredByHeader: false` removes it).
- **I-6:** `moveGuestData` can put an account over its notebook cap. This was already rejected with a
  reason in review 6.1 #8; not re-reported.

## Checked and fine

**Session checks and ownership**

- Every route handler calls `requireApiUser()`. Signed out, the API, file, output-file, upload (outside
  the proxy) and chat routes all answer 401. A forged cookie gets 401 on the API and an empty page on
  pages.
- Every server action calls `requireUser()`. Signed out, an action answers `x-action-redirect:
  /sign-in`, with nothing done. All 19 actions in the build manifest were found and tested; the "use
  server" files export nothing else.
- Pages: home and the notebook page call `requireUser()` per boundary; the notebook page also calls
  `requireReadableNotebook()`. Signed out, a page gets 307 to `/sign-in` (relative Location).
- IDOR, routes: user B on all 8 reads of A's data (page, sources panel, outputs list, source, note,
  uploaded file, output, output file) got 404 with no data. B on all 7 writes (chat, report, create,
  rename, retry and delete output, upload) got 404.
- IDOR, actions: all 17 server actions with A's IDs returned `ok:false`, and copying A's notebook was
  refused. A's notebook snapshot (sources, chunks, notes, chat, outputs) was byte-identical afterwards.
- Existence: the 404 body for "someone else's" equals the one for "missing" (source, note, file,
  output, notebook). Malformed IDs are parsed as UUIDs first (`parseNotebookId`, `z.uuid()`), so a bad
  ID is a 404, not a 500.
- Queries:
  - Every write matches the owner in its WHERE or under `lockNotebook(tx, id, userId)`.
  - Reads use `readableBy` (owner or `laptoplm-examples`) only for: the page, the sources panel,
    `getSource`, `getNote`, `listStudioOutputs`, `getStudioOutput`, `loadChat`, the file routes and the
    copy.
  - The chat's search is scoped to the notebook and its ticked ready sources (`src/lib/search`).
  - `prepareTurn` and `saveAnswerAsNote` scope message IDs by notebook (unique `(notebook_id,
    client_id)`).
  - The duplicate check is per notebook.
- Sessions under concurrency: React `cache()` in `getSession` is per request. 200 interleaved concurrent
  page and API requests of two users were each answered for the right user.

**Examples and copies**

- Examples:
  - Readable by anyone signed in: page, panel, source, note, file, output, output file.
  - Not writable: 8 actions and 3 routes as a stranger were refused, and the example snapshot was
    unchanged.
  - The chat on an example is 404 (`requireNotebook`).
- The system user:
  - It has no account row, its email is `examples@laptoplm.invalid` (not verifiable on GitHub), and its
    ID isn't in Better Auth's ID format.
  - `update-user {"id": …}` is refused ("No fields to update").
  - Nothing takes a user ID from input, and no user action can queue a job on an example notebook, so
    the quota and budget exemptions can't be borrowed.
- Copy: it is owner-or-example (`readableBy`, `FOR SHARE`) and counts against the notebook quota. Files
  are shared by key and removed only when no source names them, so deleting a copy keeps the example's
  files.

**Guest upgrade and OAuth**

- Guest to account (`moveGuestData` via `onLinkAccount`):
  - It moves notebooks, usage and quota events in one transaction before the plugin deletes the guest.
  - It runs only when the callback's browser holds the guest's cookie, or the OAuth state names the
    guest *and* that browser has the signed state cookie.
  - OAuth login CSRF is blocked: `skipStateCookieCheck` is off, and the state cookie must match
    (`better-auth/dist/state.mjs`). So nobody can pull another browser's guest data into their account.
  - The anonymous placeholder emails are `*.placeholder.invalid`, so no implicit account linking is
    possible.
- A guest can't promote itself: `update-user {"isAnonymous": false}` (and `is_anonymous`,
  `emailVerified`) is ignored or refused because the field is `input: false`; the row stayed
  `isAnonymous: true`.
- A guest sign-in over a GitHub session is refused (`refuseGuestOverAccount`); a second guest sign-in
  over a guest is refused by the plugin.
- Email/password sign-in and sign-up, `delete-user` and `change-email` are off.

**Rate limit and client IP**

- The guest limit is atomic in the database (281 tests include concurrency); 8 tries from one IP gave
  5 guests.
- Path variants (`/`, `//`, `./`, `x/../`, query) share the bucket; others 404.
- A forwarded chain is not trusted, and Caddy replaces `X-Forwarded-For`.

**CSRF and origin**

- `requireSameOrigin` is on every mutating route handler: a foreign Origin, `Origin: null`, or no Origin
  with `Sec-Fetch-Site: cross-site` all got 403. GET handlers don't mutate.
- Server actions: Next's Origin-vs-Host check refused a foreign Origin.
- Better Auth:
  - It refused sign-out from a foreign Origin, and guest sign-in from a foreign Origin or a cross-site
    navigation.
  - In production, a foreign Origin got 403 and its own Origin got through to the session check
    (`BETTER_AUTH_URL` is the https origin).
- Server actions are capped at 1 MB by Next's default. Cookies are SameSite=Lax and HttpOnly. No CORS
  headers are sent on the API or on `/api/auth`.

**Redirects and error messages**

- No user-controlled redirect: the proxy builds `/sign-in` on the request's origin, and actions redirect
  to `/notebooks/<server id>`.
- Better Auth validates `callbackURL`, `errorCallbackURL` and `newUserCallbackURL` against the trusted
  origins, with hardened relative-path parsing.
- The Better Auth `/error` page escapes its input and redirects to `/?error=` in production.
  `AuthErrorToast` shows fixed texts only.
- No `"use cache"` or `unstable_cache` anywhere, so no user data in shared caches. The PPR static
  shells carry no user data.
- Error responses are generic (`Notebook not found`, …); 500s are Next digests. Health check failures
  are logged, not returned.

**Proxy**

- It only checks that a cookie exists and is not the boundary. Every page, action and route checks
  itself. The matcher and `signedOutAction` are tested against one table (`proxy.test.ts`).

**Files**

- `/api/files/[id]`:
  - Only `kind = file` sources, after `requireReadableNotebook`.
  - `Content-Type` from the storage key's extension, never HTML.
  - `Content-Disposition: attachment` with an RFC 6266/8187 name (bidi and invisible characters, `"`,
    `\`, `%`, `/`, `:` replaced), and the real type's extension appended.
  - `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, and the sandboxing CSP
    `default-src 'none'; frame-ancestors 'none'; sandbox` (headers checked on the live response).
- `/api/studio-outputs/[id]/files/[n]`:
  - Inline only for mp3, mp4, png, jpeg and webp.
  - Single ranges: `bytes=1-2` gave 206 with `Content-Range: bytes 1-2/4`; a range past the end gave
    416; an `If-Range` header gets the whole file.
  - The position is `^\d{1,4}$`.
  - Storage keys match `^[0-9a-f-]{36}\.[a-z0-9]+$`, are resolved inside the root, and are read with
    `lstat` (no symlinks).
- `/_next/image` doesn't proxy protected files: it calls internal URLs without the user's headers, so
  `url=/api/studio-outputs/<id>/files/0` got 401 for the owner too.

**Existing tests**

- `bun test src/lib/auth src/lib/notebooks src/lib/examples/read-only.test.ts src/proxy.test.ts
  src/lib/sources/files.test.ts src/lib/studio-outputs/files.test.ts`: 281 pass, 0 fail.
