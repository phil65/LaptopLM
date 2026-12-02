# M7.2 security fixes: AUTH (authentication, sessions, request bodies, headers)

- Date: 2026-12-02. Base: `01b986b`. Branch `m7-fix-auth`.
- Sources: the Opus AUTH report (`security/auth.md`), the Gemini auth audit
  (`security/gemini-auth.md`), and from the other reports OUTPUT-3, OUTPUT-6 and
  LIMITS-7 (request bodies, headers).
- Implementer and triage: Claude (Opus 5.5). Each finding checked against the code and
  Better Auth 1.7.29 / Next.js 16.4.6 in `node_modules`; each fix has a test that fails
  without it.

## Outcomes

| ID | Source | Severity | Outcome | Commit |
| --- | --- | --- | --- | --- |
| AUTH-1 | Opus auth | high | Fixed: Better Auth's route lets only the endpoints the app uses through (`src/lib/auth/guard.ts`); `/update-user` is a 404 before Better Auth runs, so no name of any length is stored. Test: `guard.test.ts` (the name stays). | `4f46dc0` |
| AUTH-2 | Opus auth | high | Fixed: the auth route reads a body under a 16 KiB cap before Better Auth parses it (Content-Length refused unread, chunked cut at the cap; 413). Next's proxy buffer lowered from 10 MB to 1 MiB + 64 KiB (`proxyClientMaxBodySize`, `next.config.ts`). Caddy caps (`Caddyfile.laptoplm`, for the coordinator): 16 KiB on `/api/auth/*`, 52 MiB elsewhere. Tests: `guard.test.ts` (both body kinds refused, the handler never called; a body up to the cap arrives whole). | `4f46dc0` |
| AUTH-3 | Opus auth | medium | Not this group's: the guest budget and the IPv6 bucket size are the limits group's (LIMITS-2). | |
| AUTH-4 | Opus auth | medium | Not this group's: the copy limit is the limits group's. | |
| AUTH-5 | Opus auth | low | Fixed with AUTH-1's allowlist: `POST /sign-in/anonymous`, `POST /sign-in/social`, `POST /sign-out`, `GET /callback/github`, `GET /error`; everything else (also other methods and spellings) is a 404 before Better Auth's rate limiter, so it writes no `rate_limit` row. `/get-session` stays shut: the client never subscribes to the session atom (no `useSession`; Better Auth's client fetches it only on mount of that atom), the server reads sessions through `auth.api`. Tests: `guard.test.ts` (delete-anonymous-user refused and the guest stays, no rate-limit row for an unknown path, get-session refused, the table of allowed and refused requests). | `4f46dc0` |
| AUTH-6 | Opus auth | low | Fixed: over HTTPS the cookies are `__Host-better-auth.*` (Secure, Path=/, no Domain). Better Auth has no option for the prefix (it puts `__Secure-` before any configured name), so over HTTPS its prefix is off (`useSecureCookies: false`) and `secure` comes from `defaultCookieAttributes`; over HTTP (development, E2E) nothing changes (`src/lib/auth/cookies.ts`). So a deploy doesn't sign everyone out (guests would lose their notebooks), a `__Secure-better-auth.session_token` is read under the new name until 2026-12-16 (sessions last 7 days from their last refresh; none is refreshed under the old name after the deploy): the proxy moves it in the request and the browser, the auth route in the request it hands Better Auth (sign-out from a tab opened before the deploy revokes the session; a guest's GitHub sign-in finds the guest). Not when the old name comes twice (one was set by another host). Until that date a cookie tossed under the old name works as before; then the move can go. HSTS: in `Caddyfile.laptoplm` (coordinator). Tests: `cookies.test.ts` (the guest's and the OAuth state's cookies are `__Host-` and resolve; HTTP keeps plain names; an old cookie is moved for the page and the browser; not with the new one there, twice, or after the date; sign-out with only the old cookie revokes), `proxy.test.ts`. | `4f46dc0`, the review commit (with this file) |
| AUTH I-1 | Opus auth | info | Rejected: a failed source or output of an example is readable by its ID only; the IDs aren't listed to visitors and an example's content is open to every signed-in user anyway. | |
| AUTH I-2 | Opus auth | info | No change: the 200 not-found shell carries none of the notebook (checked by the reviewer). | |
| AUTH I-3 | Opus auth | info | Fixed: GitHub's tokens aren't stored (`databaseHooks.account.create/update.before` null `accessToken`, `refreshToken`, `idToken`; the app never calls GitHub after the callback), and migration `0012_drop-oauth-tokens` clears the rows from before. Test: `cookies.test.ts` (create and a later sign-in's update store no tokens). | `4f46dc0`, the review commit (with this file) |
| AUTH I-4 | Opus auth | info | Left open: the app is on `rustrak_default` to send its events to Rustrak; taking it off needs another route to Rustrak (server setup, the owner's call). | |
| AUTH I-5 | Opus auth | info | Fixed with OUTPUT-6: `poweredByHeader: false`. | `4f46dc0` |
| AUTH I-6 | Opus auth | info | Already rejected in review 6.1 #8. | |
| Gemini #1 | Gemini auth | high | Fixed: the same as AUTH-5 (`/delete-anonymous-user` is a 404). | `4f46dc0` |
| Gemini #2 | Gemini auth | high | Rejected, as in review 6.1 #8: the guest's notebooks move all or none (refusing loses them in the OAuth callback). The active outputs moved with them are queued jobs, each metered against the budget and the account's share; worker fairness is LIMITS-3 (limits group). | |
| Gemini #3 | Gemini auth | high | (1) The window between the move and Better Auth's delete: already rejected in review 6.1 #3(c). The other way to delete a guest mid-stream, `/delete-anonymous-user`, is now shut (AUTH-5). (2) A chat or report stream after its guest was deleted counts as nobody's: the same rule in `reserve()` as LIMITS-1 (a missing user skips the share), left to the limits group; bounded to one stream's remaining calls and still under the global budget. | |
| Gemini #4 | Gemini auth | high | Fixed: tokens not stored (AUTH I-3); `/get-access-token`, `/list-accounts`, `/account-info`, `/update-user`, `/link-social`, `/unlink-account` are 404s (AUTH-5). | `4f46dc0` |
| Gemini #5 | Gemini auth | medium | Fixed: `requireSameOrigin` with neither Origin nor Sec-Fetch-Site falls back to the Referer (as Better Auth's own check), and with none of the three refuses a request that carries a cookie (403); without a cookie the session check answers (401). The E2E tests that post through Playwright's request API now send the Origin a browser adds. Test: `session.test.ts`. | `4f46dc0` |
| OUTPUT-3 | Opus output | low | Fixed in `Caddyfile.laptoplm` (`Strict-Transport-Security "max-age=31536000"`, no includeSubDomains); the coordinator installs it. Not in the app: `next.config.ts` headers are fixed at build time, where the public URL isn't known. | `4f46dc0` |
| OUTPUT-6 | Opus output | info | `X-Powered-By` off and `Cross-Origin-Opener-Policy: same-origin` on every response (unit and E2E header tests). The health route's commit stays: `scripts/deploy.sh` checks that the new commit is the one answering. | `4f46dc0` |
| LIMITS-7 | Opus limits | low | Fixed with AUTH-2 (proxy buffer 1 MiB + 64 KiB: Server Actions keep their 1 MB limit and 413, chat 64 KB and studio 16 KB bodies fit; the upload route isn't proxied). Caddy's caps for the coordinator. | `4f46dc0` |
| Gemini limits #6 | Gemini limits | medium | Not a body-size item: each upload is already capped (Content-Length and while streaming); concurrent uploads and orphan sweeping are the limits group's. | |

## For the coordinator (server)

- Caddy: install `Caddyfile.laptoplm` (HSTS, `request_body` caps), `caddy validate`,
  `systemctl reload caddy`. Not validated here (no Caddy locally). If the server's
  `.env` raises `USER_MAX_UPLOAD_MB` above 50, raise the 52 MiB cap with it.
  Check afterwards: `curl -sI https://laptoplm.phil65.cloud/sign-in` shows
  `strict-transport-security`; a 20 KB POST to `/api/auth/sign-out` gets 413.
- Migration `0012_drop-oauth-tokens` (a data update, no schema change) runs with the
  deploy; if another branch also adds a 0012, renumber one of them.
- Remove the old-cookie move (`moveLegacySessionCookie` in `src/proxy.ts`,
  `LEGACY_SESSION_COOKIE*` in `src/lib/auth/cookies.ts`) after 2026-12-16.

## Gemini's review of these fixes

Gemini (Neon high) on `01b986b..`4f46dc0``, with the repository; focus: whether each fix
closes its finding, and regressions.

| # | Finding | Outcome |
| --- | --- | --- |
| 1 | The old-cookie move keeps cookie tossing open until the date and promotes a tossed `__Secure-` cookie to `__Host-`; with two cookies of the old name, last-wins picks the tossed one | Partly fixed: with the old name twice nothing moves (`movedSessionCookie`; test). A single tossed cookie under the old name works until 2026-12-16 as it did before AUTH-6: the price of not signing everyone out on deploy, and bounded by the date. Re-promoting after a sign-out finds a revoked session. |
| 2 | Routes outside the proxy (`/api/auth`, `/sign-in`, the upload) don't see the moved cookie: a sign-out from a tab opened before the deploy doesn't revoke the session (and the next page signs the user back in); a guest's GitHub sign-in from such a tab doesn't find the guest | Fixed: the auth route reads the old cookie under the new name too (request only; Better Auth sets or clears the new one itself); test: sign-out with only the old cookie revokes. `/sign-in` then works too (its buttons go through the auth route). The upload from such a tab answers 401 until any other request (a page, an action) has moved the cookie: accepted. |
| 3 | Tokens stored before the deploy stay | Fixed: migration `0012_drop-oauth-tokens`. |

#### 1. High — Legacy cookie migration keeps cookie tossing (AUTH-6) exploitable and upgrades a tossed `__Secure-` cookie into a 7-day `__Host-` cookie

- **Location:** [src/proxy.ts:56-81](file:///home/phil65/dev/.laptoplm-worktrees/fix-auth/src/proxy.ts#L56-L81) (see also [src/lib/auth/cookies.ts:4-20](file:///home/phil65/dev/.laptoplm-worktrees/fix-auth/src/lib/auth/cookies.ts#L4-L20))
- **What is wrong:** Until `LEGACY_SESSION_COOKIE_UNTIL` (`2026-12-16`), `moveLegacySessionCookie` unconditionally copies any incoming `__Secure-better-auth.session_token` cookie into a host-only `Set-Cookie: __Host-better-auth.session_token=...; Max-Age=604800` and attempts to delete `__Secure-better-auth.session_token` without a `Domain` attribute.
- **Concrete scenario:**
  1. Under the exact AUTH-6 threat model, another host under the parent domain (`other.phil65.cloud`) plants an attacker's guest session cookie in a victim's browser via `Set-Cookie: __Secure-better-auth.session_token=<attacker_token>; Domain=phil65.cloud; Path=/; Secure`.
  2. When a signed-out or first-time visitor opens `https://laptoplm.phil65.cloud/`, `proxy` sees `hasCookie === true` and `moveLegacySessionCookie` promotes `<attacker_token>` into a host-only `__Host-better-auth.session_token` with a 7-day `Max-Age` (surviving even past `2026-12-16` once promoted).
  3. Line 79 (`response.cookies.set(LEGACY_SESSION_COOKIE, "", { ...attributes, maxAge: 0 })`) has no `Domain`, so it only clears a host-only cookie and leaves the `Domain=phil65.cloud` cookie intact. If the victim signs out later (clearing `__Host-better-auth.session_token`), the next visit to `/` re-promotes the attacker's cookie back into `__Host-better-auth.session_token`.
  4. Even if a pre-deploy victim already has a legitimate host-only `__Secure-better-auth.session_token`, if a sibling subdomain also set a `Domain=phil65.cloud` cookie of the same name, browsers send both in `Cookie` (typically host-only first, newer domain cookie second). Next's `parseCookie` (`@edge-runtime/cookies`) stores pairs in a `Map` with last-value-wins semantics, so `request.cookies.get(LEGACY_SESSION_COOKIE)` picks the attacker's cookie, promotes it to `__Host-`, and expires the victim's real host-only cookie.
- **Confidence:** high

---

#### 2. High — `config.matcher` skips `/api/auth`, `/sign-in`, and uploads, breaking sign-out and guest-to-GitHub linking for pre-deploy open tabs

- **Location:** [src/proxy.ts:111-113](file:///home/phil65/dev/.laptoplm-worktrees/fix-auth/src/proxy.ts#L111-L113) (interacting with [src/proxy.ts:56-94](file:///home/phil65/dev/.laptoplm-worktrees/fix-auth/src/proxy.ts#L56-L94))
- **What is wrong:** `moveLegacySessionCookie` only runs on paths matched by `proxy`, which excludes `/api/auth/*`, `/sign-in`, and `/api/notebooks/[id]/sources/upload`. Any user who already has a tab open across the deploy (holding only `__Secure-better-auth.session_token` and no `__Host-better-auth.session_token`) hits those routes without the cookie being translated.
- **Concrete scenario:**
  1. **Sign-out silently fails and later re-authenticates the user:** A pre-deploy signed-in user clicks **Sign out** ([src/components/user-menu.tsx:25](file:///home/phil65/dev/.laptoplm-worktrees/fix-auth/src/components/user-menu.tsx#L25)) -> `POST /api/auth/sign-out` bypasses `proxy`. Better Auth's `signOut` looks only for `__Host-better-auth.session_token`, finds nothing, **does not delete the session in Postgres**, only clears `__Host-better-auth.session_token` (leaving `__Secure-better-auth.session_token` in the browser), and still returns `200 { success: true }`. `UserMenu` navigates to `/sign-in` (also excluded from `proxy`), where `getSession()` returns `null`, so the user appears signed out. On the next visit to `/` (or any proxied page), `moveLegacySessionCookie` promotes the unrevoked `__Secure-` cookie into a fresh 7-day `__Host-` cookie, silently signing the user back in.
  2. **Guest-to-GitHub linking silently strands the guest's notebooks:** A pre-deploy guest on an open tab clicks **Sign in with GitHub** ([src/components/user-menu.tsx:39](file:///home/phil65/dev/.laptoplm-worktrees/fix-auth/src/components/user-menu.tsx#L39)) -> both `POST /api/auth/sign-in/social` and `GET /api/auth/callback/github` bypass `proxy`. Better Auth's `anonymous` plugin (`before` hook on `/sign-in/social` and `after` hook on `/callback/github`) looks for `__Host-better-auth.session_token`, finds no anonymous session, and never calls `onLinkAccount` (`moveGuestData`). The callback issues `__Host-better-auth.session_token` for the GitHub account and redirects to `/`, where `moveLegacySessionCookie` sees `SESSION_COOKIE` present and ignores the old guest cookie — permanently stranding the guest's notebooks.
  3. **Direct upload fails with 401:** `POST /api/notebooks/[id]/sources/upload` is also excluded (`STREAMED_BODY`), so uploading from a pre-deploy open tab returns `401` before any proxied request migrates the cookie.
- **Confidence:** high

---

#### 3. Medium — `databaseHooks` stops storing new OAuth tokens, but leaves pre-existing GitHub tokens in Postgres (AUTH I-3)

- **Location:** [src/lib/auth/server.ts:61-67](file:///home/phil65/dev/.laptoplm-worktrees/fix-auth/src/lib/auth/server.ts#L61-L67)
- **What is wrong:** Nulling `accessToken`, `refreshToken`, and `idToken` in `databaseHooks.account.{create,update}.before` only affects rows inserted or updated after this deploy; no migration clears existing rows in the `account` table.
- **Concrete scenario:** Production already has live accounts from before the deploy (as assumed by the legacy cookie migration in [src/lib/auth/cookies.ts:14-20](file:///home/phil65/dev/.laptoplm-worktrees/fix-auth/src/lib/auth/cookies.ts#L14-L20)). Any GitHub user who signed in prior to this deploy and does not perform a fresh GitHub OAuth sign-in retains their previously stored `access_token` (and `refresh_token`/`id_token`, if present) in `account` indefinitely, leaving AUTH I-3 only partially closed for existing data.
- **Confidence:** high
