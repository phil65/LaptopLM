## Security Audit — Authentication & Authorization

Audited every route handler in `src/app/api`, every Server Action in `src/app/actions`, pages/proxy (`src/proxy.ts`, `src/app/page.tsx`, `src/app/notebooks/[id]/page.tsx`), auth/session/linking code (`src/lib/auth/*`, `src/lib/notebooks/link.ts`, Better Auth 1.7.x internals), example-notebook read-only enforcement, `copyNotebook`, and all file/query modules in `src/lib`.

No cross-user IDORs or example-notebook write bypasses were found in `src/app/api`, `src/app/actions`, or `src/lib/*/queries.ts` (all writes enforce `ownerId = userId`, reads use `readableBy`, and file routes enforce `requireReadableNotebook` with `nosniff`, `private, no-store`, and `FILE_POLICY` CSP). The concrete defects found are in Better Auth endpoint exposure, guest-to-account linking, and same-origin edge handling:

---

### 1. Enabled `/api/auth/delete-anonymous-user` lets guests cascade-delete DB rows while permanently orphaning stored files on disk

- **Location:** [src/lib/auth/server.ts:68-82](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/auth/server.ts#L68-L82), [src/app/api/auth/[...all]/route.ts:8-10](file:///home/phil65/dev/.laptoplm-worktrees/security/src/app/api/auth/%5B...all%5D/route.ts#L8-L10), [src/lib/db/schema.ts:167-169](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/db/schema.ts#L167-L169)
- **What is wrong:** Better Auth's `anonymous()` plugin registers `POST /api/auth/delete-anonymous-user` by default (`node_modules/better-auth/dist/plugins/anonymous/index.mjs:106-157`), and `authOptions` neither disables that path nor runs file cleanup on user deletion. When invoked by an anonymous guest, Better Auth calls `internalAdapter.deleteUser(session.user.id)`, which cascades to `notebook`, `source`, `studio_output`, and `quota_event` in Postgres without calling `deleteNotebook`, `removeUnreferencedFiles`, or `removeFiles`. Every uploaded file (`source.file_key`) and generated studio file (`studio_output.files`) owned by that guest is left permanently orphaned on `/data/files` with no DB rows pointing to them and no garbage collector. (This also lets a guest delete their own `user` row mid-stream — see Finding 3.)
- **Concrete scenario:**
  1. A guest signs in via `POST /api/auth/sign-in/anonymous`, creates 3 notebooks, and uploads 10 × 20 MB PDFs per notebook (600 MB in `/data/files`) and/or generates studio audio/video files.
  2. The guest calls `POST /api/auth/delete-anonymous-user` with their session cookie and `Origin: https://laptoplm.phil65.cloud`.
  3. Better Auth returns `200 { "success": true }` and deletes the `user` row. Postgres cascades the deletion of all `notebook`, `source`, and `studio_output` rows, while all 600 MB+ of files remain stranded on the `/data/files` volume permanently (invisible even to a future stale-guest cleanup script walking DB rows). Repeating at 5 guests/hour per IP accumulates ~3 GB/hour of unreachable disk usage.
- **Fix:** Disable the endpoint via Better Auth's `disabledPaths: ["/delete-anonymous-user"]` in `authOptions` (`node_modules/better-auth/dist/api/index.mjs:169-171`). Avoid `anonymous({ disableDeleteAnonymousUser: true })` alone unless you handle guest deletion yourself, because `anonymous/index.mjs:204` also skips post-link guest deletion when that flag is set.
- **Confidence:** high

---

### 2. Guest-to-account linking (`moveGuestData`) bypasses `USER_MAX_NOTEBOOKS` and `MAX_ACTIVE_STUDIO_OUTPUTS` caps

- **Location:** [src/lib/notebooks/link.ts:25-37](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/notebooks/link.ts#L25-L37), [src/lib/auth/server.ts:73-81](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/auth/server.ts#L73-L81), [src/lib/notebooks/queries.ts:100-121](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/notebooks/queries.ts#L100-L121), [src/lib/studio-outputs/queries.ts:168-178](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/studio-outputs/queries.ts#L168-L178)
- **What is wrong:** When an anonymous guest signs into an *existing* GitHub account, `onLinkAccount` invokes `moveGuestData(anonymousUser.user.id, newUser.user.id, tx)`, which unconditionally executes `UPDATE notebook SET owner_id = toUserId WHERE owner_id = fromUserId`. Unlike `createNotebook`/`copyNotebook` (`checkNotebookQuota`) and `createStudioOutput`/`retryStudioOutput` (`checkCap`), `moveGuestData` does not take the per-user advisory locks (`notebook-cap:${toUserId}`, `studio-output-cap:${toUserId}`) and performs no quota check against `USER_MAX_NOTEBOOKS` (50) or `MAX_ACTIVE_STUDIO_OUTPUTS` (20).
- **Concrete scenario:**
  1. A user with GitHub account `U` already has 50 notebooks (`USER_MAX_NOTEBOOKS`) and/or 20 queued/running studio outputs (`MAX_ACTIVE_STUDIO_OUTPUTS`).
  2. In an incognito window (or after signing out), they click "Try as guest" (`POST /api/auth/sign-in/anonymous`), create 3 notebooks (or copy 3 example notebooks), and/or queue 20 studio outputs.
  3. They click "Sign in with GitHub" and complete OAuth as `U`. `moveGuestData` transfers all 3 notebooks and their 20 active studio outputs to `U`, resulting in 53 notebooks and 40 active studio jobs on `U`. Repeating across guest sign-ins allows unbounded accumulation of notebooks and concurrent studio jobs under a single account.
- **Fix:** In `moveGuestData`, acquire `pg_advisory_xact_lock(hashtextextended('notebook-cap:' || toUserId, 0))` (and `studio-output-cap:${toUserId}`) and verify the combined notebook count against `quotasFor("user").maxNotebooks` (and active studio outputs against `MAX_ACTIVE_STUDIO_OUTPUTS`), rejecting the link or capping the move when the destination account would exceed its limits.
- **Confidence:** high

---

### 3. Race between `moveGuestData` and guest deletion drops concurrent guest writes and lets in-flight chat/report streams bypass per-user spend limits

- **Location:** [src/lib/auth/server.ts:73-81](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/auth/server.ts#L73-L81), [src/lib/notebooks/link.ts:25-46](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/notebooks/link.ts#L25-L46), [src/lib/chat/answer.ts:240](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/chat/answer.ts#L240), [src/lib/studio/reports.ts:362-366](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/studio/reports.ts#L362-L366), [src/lib/usage/budget.ts:111-126](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/usage/budget.ts#L111-L126), [src/lib/usage/budget.ts:154-162](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/usage/budget.ts#L154-L162)
- **What is wrong:** Two interacting issues when a guest account is deleted during linking (or via Finding 1):
  1. **Unprotected window between `moveGuestData` and `deleteUser`:** `onLinkAccount` commits `moveGuestData(guestId, accountId)` in its own transaction while the guest's session row is still valid; Better Auth then deletes the guest user in a separate query (`node_modules/better-auth/dist/plugins/anonymous/index.mjs:206`). Any concurrent guest mutation committing in that window (`createNotebook`/`copyNotebook`, `takeQuota`, or `reserve`) writes rows with `guestId`, which `deleteUser` then immediately `CASCADE`-deletes (losing the notebook/quota event and orphaning any uploaded file) or sets `usage.user_id = NULL` (`ON DELETE SET NULL`).
  2. **Static `userId` in chat and studio report scopes:** Unlike worker jobs (which resolve `owner: () => jobOwner(job.payload)` per model call), `chatResponse` (`answer.ts:240`) and `reportResponse` (`reports.ts:362`) pass a static `userId`. If the guest is deleted while a chat or report stream is running, every subsequent model call in that stream (chat makes up to 4 LLM steps + 6 `embedQuery` calls) calls `reserve({ userId: guestId })`. In `budget.ts:154-162`, `tierOf` finds no user row (`known: false`), so `refusal()` skips the per-user spend cap (`if (!tier.known || tier.exempt) return undefined`) and records `usage.user_id = NULL` instead of charging the linked account.
- **Concrete scenario:**
  1. A guest at `$0.99` of their `$1.00` `GUEST_DAILY_SPEND_USD` limit starts `POST /api/notebooks/<id>/chat` (passing `admitAiRequest`), and immediately completes GitHub sign-in (or calls `POST /api/auth/delete-anonymous-user`) in another tab.
  2. Once `guestId` is deleted, the chat's remaining model steps and search-embedding calls hit `reserve({ userId: guestId })`, see `tier.known === false`, bypass the per-user daily spend limit completely, and are never attributed to the linked account's daily spend.
  3. Likewise, a concurrent `copyNotebookAction` or `createNotebookAction` from a second guest tab that inserts after `moveGuestData` commits and before `deleteUser(guestId)` runs is immediately cascade-deleted instead of moved.
- **Fix:**
  1. Set `disableDeleteAnonymousUser: true` only alongside disabling `/delete-anonymous-user` (Finding 1), and perform session revocation (`DELETE FROM session WHERE user_id = fromUserId`), `moveGuestData`, and `DELETE FROM "user" WHERE id = fromUserId` inside a **single** transaction in `onLinkAccount` (after acquiring `pg_advisory_xact_lock('notebook-cap:' || fromUserId)`).
  2. In `chatResponse` and `reportResponse`, resolve `owner` dynamically via `notebook.ownerId` (matching `jobOwner`), and in `budget.ts:reserve()` reject or apply the guest spend cap when a non-null `call.userId` is missing instead of treating it as exempt.
- **Confidence:** high

---

### 4. GitHub OAuth access tokens are stored in plaintext and retrievable by same-origin JS via unused Better Auth endpoints

- **Location:** [src/lib/auth/server.ts:33-88](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/auth/server.ts#L33-L88), [src/lib/env.ts:20](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/env.ts#L20), [src/app/api/auth/[...all]/route.ts:8-10](file:///home/phil65/dev/.laptoplm-worktrees/security/src/app/api/auth/%5B...all%5D/route.ts#L8-L10)
- **What is wrong:** Although `src/lib/env.ts:20` states that `BETTER_AUTH_SECRET` "encrypts OAuth tokens", `authOptions` does not set `account: { encryptOAuthTokens: true }`. In Better Auth (`node_modules/better-auth/dist/oauth2/utils.mjs:21-27`), `access_token` is stored in plaintext unless `encryptOAuthTokens` is explicitly enabled. Additionally, `/api/auth/[...all]` exposes unused Better Auth endpoints by default: `GET /api/auth/list-accounts`, `POST /api/auth/get-access-token`, `GET /api/auth/account-info`, `POST /api/auth/update-user` (which accepts an unbounded `name`/`image` in `update-user.mjs:13, 51-67` with no length cap), `POST /api/auth/link-social`, and `POST /api/auth/unlink-account`.
- **Concrete scenario:**
  1. A user signs in with GitHub (`read:user`, `user:email`). Their raw GitHub OAuth `access_token` is persisted in plaintext in `account.access_token`, exposing live GitHub tokens on any DB/backup leak.
  2. Because `POST /api/auth/get-access-token` and `GET /api/auth/list-accounts` are enabled, any same-origin script (e.g., if an XSS bug is introduced despite `HttpOnly` session cookies) can fetch `/api/auth/list-accounts` and `POST /api/auth/get-access-token` to exfiltrate the user's GitHub OAuth token, even though LaptopLM never uses GitHub tokens after sign-in.
  3. Any guest can `POST /api/auth/update-user` with a multi-megabyte `name` string (stored in `user.name` and serialized into SSR props of `UserMenu` on every page load).
- **Fix:** Enable `account: { encryptOAuthTokens: true }` in `authOptions` (or scrub unused `accessToken` in a database hook) and add `disabledPaths: ["/delete-anonymous-user", "/get-access-token", "/refresh-token", "/account-info", "/update-user", "/link-social", "/unlink-account", "/list-accounts"]` so only the auth endpoints LaptopLM uses remain reachable.
- **Confidence:** high

---

### 5. `requireSameOrigin` permits cookie-bearing mutating requests when both `Origin` and `Sec-Fetch-Site` are absent

- **Location:** [src/lib/auth/session.ts:50-63](file:///home/phil65/dev/.laptoplm-worktrees/security/src/lib/auth/session.ts#L50-L63)
- **What is wrong:** `requireSameOrigin` allows a mutating request (`POST`/`PATCH`/`DELETE`) whenever `origin === null && site === null`, even if a `Cookie` header is present. Its stated purpose (lines 42-48) is defense in depth against CSRF in older or unusual browsers where `SameSite=Lax` may not apply — yet those exact browsers (and proxies/privacy tools that strip Fetch Metadata / `Origin`) are the ones that can issue cross-origin form/multipart POSTs with cookies and without `Origin` or `Sec-Fetch-Site`. Compare Better Auth's own `validateOrigin` (`node_modules/better-auth/dist/api/middlewares/origin-check.mjs:108-111`), which rejects any cookie-bearing mutating request lacking a valid `Origin` or `Referer`.
- **Concrete scenario:** A user on an older browser or behind a header-stripping proxy visits an attacker's page that auto-submits a cross-origin `<form method="POST" enctype="multipart/form-data">` to `/api/notebooks/<id>/sources/upload` (or a `text/plain` form POST with JSON body to `/api/notebooks/<id>/chat` or `/api/notebooks/<id>/studio/report`, none of which check `Content-Type: application/json`). Because the request carries the session cookie with neither `Origin` nor `Sec-Fetch-Site`, `requireSameOrigin` returns `null` and executes the mutation.
- **Fix:** When `origin === null && site === null`, reject with 403 if `request.headers.has("cookie")` (optionally falling back to checking `new URL(referer).origin === ownOrigin`), leaving cookieless non-browser/test requests unaffected.
- **Confidence:** medium (modern browsers send `Origin` on all POSTs and enforce `SameSite=Lax`, so exploitation requires an older/unusual browser or header-stripping proxy — the exact defense-in-depth case this helper targets)
