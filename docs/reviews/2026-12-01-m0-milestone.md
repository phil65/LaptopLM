# Review: M0 milestone (2026-12-01)

- What: all of M0 (`410c58a..7d720e3`), reviewed in three parts because the
  range exceeds the review size limit: server logic (`src/lib`, worker,
  proxy), UI (app and components without generated shadcn code), and
  infrastructure (Docker, compose, CI, scripts, configs). Focus: problems
  between tasks, which the per-task reviews couldn't see.
- Reviewer: Gemini 4 Neon (high), three parallel runs, diff only.
- Triage: Claude (Opus 5.5). Fixes by one Opus subagent, checked by the
  coordinator; the deploy flow verified from a cold start.

## How the findings were handled

| # | Finding | Outcome |
| --- | --- | --- |
| L1 | Static-file exemption also under `/api` and `/notebooks` | Fixed |
| L2 | `requireUser()` redirects in route handlers | Fixed: `requireApiUser()` (401 JSON) for route handlers |
| L3 | `closeDb()` leaves the cached auth instance with a closed pool | Accepted: only matters inside tests |
| L4 | Empty env strings defeat defaults | Fixed: empty means unset, for every variable |
| L5 | Strict unhandled-rejection mode may exit before flushing | Rejected: verified in task 0.8, the event arrives before exit |
| L6 | Race between the guest data move and the guest's deletion | Accepted (as in task 0.5); M1 notes that jobs and sources follow notebooks |
| U1 | Health check's in-flight promise vs. a hung connection | Accepted: bounded by the pool size |
| U2 | Soft navigation after sign-in/out keeps old pages in the router cache | Fixed: full page loads |
| U3 | A stale `/sign-in` tab could replace a real session with a guest | Fixed: server refuses guest sign-in with a valid real session |
| U4 | Expired-session redirects vs. `callAction` | Rejected: Next 16.4.6 rejects the action with a redirect error that `callAction` rethrows (checked in Next's source) |
| U5 | No error boundaries; "New notebook" throws unhandled | Fixed: `error.tsx` (root and notebook) with `retry()`, `callAction` |
| U6 | GitHub errors land nowhere | Fixed: `errorCallbackURL`, a toast; errors before the OAuth state is read still show Better Auth's page |
| I1 | `bun lint` might run Bun's built-in linter | Rejected: Bun 1.4.5 has none; CI ran oxlint |
| I2 | `bun test` uses the dev database locally | Accepted: intended |
| I3 | Deploy doesn't check the worker | Fixed: heartbeat file and healthcheck; M1 keeps it fresh during long jobs |
| I4 | `pg_isready` over the socket in CI and dev | Fixed |
| I5 | E2E shares a storage directory | Fixed: one per run |
| I6 | Signals on CI cancellation | Accepted: cosmetic |
| I7 | Three services build the same image tag | Fixed: built once in `deploy.sh`; `pull_policy: never` |
| I8 | CI type check without `.next/types` | Fixed: `next typegen` first |

## Gemini's reports

### Server logic

### 1. `src/proxy.ts:9,18,53` — `STATIC_FILE` and `config.matcher` exempt `/api/*` and `/notebooks/*` paths ending in static extensions

- **What is wrong:** `STATIC_FILE` (`/\.(?:png|jpe?g|svg|gif|webp|ico|css|js|map|txt|woff2?)$/`) and the matching negative lookahead in `config.matcher` run before the `/api/*` check and apply to *every* pathname prefix. Meanwhile, `src/lib/storage/index.ts:12-23` generates storage keys ending in `.png`, `.jpg`, and `.txt` alongside `.pdf`, `.md`, `.mp3`, etc.
- **Scenario:** In M1, a route serves or references stored files or sources by key/filename (e.g., `GET /api/files/<uuid>.png`, `GET /api/files/<uuid>.txt`, or `GET /api/notebooks/<id>/sources/notes.txt`). An unauthenticated request without a session cookie matches `STATIC_FILE` and is skipped by `config.matcher`, so the proxy passes it through instead of returning `401 { error: "unauthorized" }`—while `/api/files/<uuid>.pdf` on the exact same route gets `401`. Similarly, `GET /notebooks/notes.txt` skips the `/sign-in` redirect despite the comment that dotted routes stay protected.
- **Confidence:** high

---

### 2. `src/lib/auth/session.ts:9,22-26` — `requireUser()` redirects (`307`) instead of returning `401`, clashing with `proxy.ts`'s API auth contract

- **What is wrong:** `src/proxy.ts:19-20,27-28,35-36` defines `/api/*` unauthenticated responses as `401 { error: "unauthorized" }` and deliberately lets requests with stale/forged cookies through so the server handler performs the real check. However, `src/lib/auth/session.ts` ("For server components, actions and route handlers") only provides `requireUser()`, which calls `redirect("/sign-in")`, and exports no `401`-returning guard for Route Handlers.
- **Scenario:** In M1/M2 (source upload `POST /api/notebooks/[id]/sources`, file download, or streaming `POST /api/chat`), a client with an expired or revoked session cookie passes `src/proxy.ts`. If the route handler uses `requireUser()`, Next.js returns `307 Location: /sign-in`. Browser `fetch()` follows the `307` and replays the `POST` (including body/upload) to `/sign-in` (resulting in `405` or HTML) instead of returning `401 { error: "unauthorized" }`.
- **Confidence:** high

---

### 3. `src/lib/auth/server.ts:79-86` & `src/lib/db/index.ts:33-37` — `closeDb()` leaves `getAuth()` cached with a closed `Bun.SQL` pool

- **What is wrong:** `getAuth()` caches an `Auth` instance on `globalThis.laptoplmAuth` that captures the `Db` instance from `getDb()` in both `drizzleAdapter(db, ...)` and `onLinkAccount`'s `db.transaction(...)`. `closeDb()` closes `globalThis.laptoplmDb.$client` and clears `laptoplmDb`, but does not clear `laptoplmAuth`.
- **Scenario:** In the single-process `bun test` run, `src/lib/db/index.test.ts:42` calls `await closeDb()`. If any test file calls `getAuth()` (or `getSession()`/`requireUser()`) before `src/lib/db/index.test.ts` runs, every subsequent test file that calls `getAuth()` receives the cached `Auth` instance still bound to the closed client and fails all auth DB queries, even though `getDb()` opened a new pool. Any future runtime shutdown/reset calling `closeDb()` hits the same stale-client failure.
- **Confidence:** high

---

### 4. `src/lib/env.ts:33,48` — Empty strings from Compose/env break defaulted `GUEST_SIGNINS_PER_HOUR` and `STORAGE_DIR`

- **What is wrong:** `src/lib/env.ts:54-56` explicitly preprocesses `""` to `undefined` for `observabilityEnv` because Compose interpolation (`VAR=${VAR:-}`) can pass `""` for unset variables. The two defaulted variables in the same module do not do this: `GUEST_SIGNINS_PER_HOUR` uses `z.coerce.number().int().positive().default(5)` and `STORAGE_DIR` uses `z.string().min(1).default("./.data/files")`. In Zod, `.default(...)` only triggers on `undefined`.
- **Scenario:** If `compose.yml` passes `GUEST_SIGNINS_PER_HOUR=${GUEST_SIGNINS_PER_HOUR:-}` or `.env` contains `GUEST_SIGNINS_PER_HOUR=`, `z.coerce.number()` coerces `""` to `0`, `.positive()` rejects it, and `authEnv()` throws `Invalid auth environment` on the first auth request instead of defaulting to `5`. Likewise, `STORAGE_DIR=""` throws `Invalid storage environment` instead of using `"./.data/files"`. *(Missing context: check `compose.yml` and `.env.example` to see whether either variable is passed with `${VAR:-}` or left blank.)*
- **Confidence:** high (for the schema behavior; medium on whether current Compose config triggers it)

---

### 5. `src/worker/index.ts:15-20` — `onUnhandledRejectionIntegration({ mode: "strict" })` can exit before flushing the error to Rustrak

- **What is wrong:** The worker relies on `Sentry.onUnhandledRejectionIntegration({ mode: "strict" })` with the assumption (lines 11–13) that unhandled rejections are reported, flushed, and then exit the process. Unlike `onUncaughtExceptionIntegration` (which flushes with a timeout before exiting), Sentry's Node/Bun `onUnhandledRejectionIntegration` in `"strict"` mode calls `captureException` and then calls `process.exit(1)` synchronously without awaiting `flush()`/`close()`.
- **Scenario:** In M1, an ingestion job triggers an unhandled promise rejection with `SENTRY_DSN` configured. The worker calls `process.exit(1)` immediately after queueing the event, aborting the in-flight HTTP request to Rustrak so the crash report is silently lost. *(Missing context: check the installed `@sentry/bun` / `@sentry/node` version's `onunhandledrejection` implementation and verify an unhandled rejection against a fake ingest server.)*
- **Confidence:** medium

---

### 6. `src/lib/auth/server.ts:55-63` & `src/lib/notebooks/link.ts:23-36` — Race between `moveGuestData()` and Better Auth deleting the guest user (`ON DELETE CASCADE`)

- **What is wrong:** `onLinkAccount` moves `fromUserId`'s rows in its own transaction and commits while the guest's session is still active and before Better Auth executes `DELETE FROM "user" WHERE id = fromUserId` (with `ON DELETE CASCADE` on `notebook.ownerId` and planned M1/M6 tables).
- **Scenario:**
  1. **M0/M1 concurrent tab:** A guest finishes GitHub sign-in in Tab 1; after `moveGuestData` commits and before Better Auth deletes the guest user, Tab 2 (still holding the valid guest session cookie) creates a notebook (or M1 source). Better Auth then deletes the guest user and `ON DELETE CASCADE` silently deletes the newly created row (and in M1 leaves its file in `STORAGE_DIR` orphaned).
  2. **M1 in-flight worker job:** A guest uploads a source and immediately links to GitHub while the worker is executing an ingestion job holding `guestId`. After the guest user row is deleted, any DB write the running job performs referencing `guestId` (e.g., usage tracking or follow-up job) fails with a foreign-key violation (`23503`).
- **Confidence:** medium

### UI

### 1. `src/app/api/health/route.ts:17-39` — `inFlight` clears on timeout while the hung DB query still holds a pool connection

- **What is wrong:** `ping()` clears `inFlight` in `pingOnce().finally(...)`, which runs as soon as the 3 s `timeout` rejects — not when `getDb().execute(sql`select 1`)` actually finishes. The comment explicitly notes that a timed-out query holds its pool connection for 15 s+ when Postgres hangs and introduces `inFlight` so a flood on this public endpoint cannot exhaust the shared pool. Because `inFlight` resets every 3 s while prior queries remain hung, steady traffic still accumulates pinned connections in the pool.
- **Scenario:** Postgres stalls or drops packets (queries hang for 30 s) on a 10-connection pool while the container healthcheck or external requests hit `GET /api/health`. At `t=0s`, query #1 takes pool slot 1; at `t=3s`, `timeout` rejects and `.finally()` resets `inFlight = undefined` while query #1 still holds slot 1; at `t=3.1s`, query #2 takes slot 2; within ~30 s, all 10 pool connections are pinned by hung health pings, starving the rest of the app (including M1 ingestion jobs and chat queries) even after Postgres recovers.
- **Fix direction:** Store the underlying `getDb().execute(...)` promise in `inFlight` (cleared only when that query settles, with `.catch(() => {})` attached) and race `inFlight` against a per-request timeout in `GET()`.
- **Confidence:** High

---

### 2. `src/components/user-menu.tsx:25-36` (and `src/app/sign-in/sign-in-buttons.tsx:40-50`) — Soft navigation across sign-out/sign-in leaves prior-session pages in the Client Router Cache / React `<Activity>`

- **What is wrong:** `UserMenu.signOut()` clears the session via `authClient.signOut()` (a plain `fetch` to `/api/auth/sign-out`, which does not invalidate Next.js's Client Router Cache) and navigates with `router.replace("/sign-in")` without `router.refresh()` or a full document navigation (`window.location.assign("/sign-in")`). As the comments in `user-menu.tsx:21` and `sign-in-buttons.tsx:23` note, Next.js keeps visited routes alive via React `<Activity>` and the client router cache across soft navigations.
- **Scenario:** User A signs in on a shared machine, views `/` (notebook grid), opens `/notebooks/<id>`, and clicks **Sign out** in `UserMenu`. `router.replace("/sign-in")` replaces `/notebooks/<id>` in history, leaving `/` in browser history and in the client cache / `<Activity>`. Pressing **Back** returns to `/` and renders User A's cached notebook titles, emojis, dates, and username even though they are signed out. Once M1/M2 add sources and chat transcripts, navigating between notebooks before signing out can similarly retain sensitive workspace state in memory/DOM. Signing out and immediately signing in as a guest via `router.replace("/")` also never flushes prior-user router cache entries.
- **Confidence:** High

---

### 3. `src/app/sign-in/sign-in-buttons.tsx:40-50` & `src/app/sign-in/page.tsx:40-44` — A stale `/sign-in` tab allows "Try as guest" to overwrite an active GitHub session

- **What is wrong:** `src/app/sign-in/page.tsx:40` states the invariant `"Try as guest" must not replace a GitHub session`, but only enforces it at page-render time (`SignedOutOnly`). `sign-in-buttons.tsx:44` already anticipates stale open `/sign-in` tabs for guests (`ANONYMOUS_USERS_CANNOT_SIGN_IN_AGAIN_ANONYMOUSLY`), yet Better Auth's built-in `anonymous` plugin only rejects when `session.user.isAnonymous` is true — it does not block a *non-anonymous* signed-in session from calling `POST /api/auth/sign-in/anonymous`.
- **Scenario:** A user has `/sign-in` open in Tab 1 and Tab 2, signs in with GitHub in Tab 2 (setting the GitHub session cookie), then switches to Tab 1 and clicks **Try as guest**. `authClient.signIn.anonymous()` creates a fresh anonymous user and overwrites the GitHub session cookie, silently logging the user out of GitHub into an empty guest account.
- **What to check:** Check `src/lib/auth/server.ts` to verify whether a Better Auth `before` hook rejects `/sign-in/anonymous` when a non-anonymous session is present (and if so, handle that error code in `sign-in-buttons.tsx` by redirecting to `/`).
- **Confidence:** Medium

---

### 4. `src/app/actions/notebooks.ts:68-89`, `src/app/notebooks/[id]/notebook-header.tsx:49-60`, `src/components/notebook-card.tsx:108-118,163-176` — Expired-session `redirect()` from Server Actions conflicts with the `callAction` -> `ActionResult` contract

- **What is wrong:** `renameNotebookAction`, `setNotebookEmojiAction`, and `deleteNotebookAction` call `await requireUser()` before running mutations, while every client caller invokes them through `callAction(...)` and immediately reads `result.ok` (with `DeleteDialog` showing `toast.success("Deleted ...")` whenever `result.ok` is true). In Next.js App Router, when a Server Action called from client JS triggers `redirect("/sign-in")`, the client-side promise resolves to `undefined` while navigation starts instead of returning an `ActionResult`.
- **Scenario:** User signs out in Tab 1 (or their session expires), then in Tab 2 renames or deletes a notebook on `/` or edits title/emoji on `/notebooks/[id]`. `requireUser()` triggers a redirect and the action returns `undefined` to `callAction`:
  - If `callAction` returns `undefined` through, `result.ok` throws `TypeError: Cannot read properties of undefined (reading 'ok')`.
  - If `callAction` maps `undefined` to `{ ok: false, error }`, the user gets a spurious error toast ("Couldn't delete, try again") during the sign-in redirect.
  - If `callAction` maps `undefined` to `{ ok: true }`, `DeleteDialog` (`notebook-card.tsx:175`) flashes `Deleted "<title>"` even though nothing was deleted.
  (Only parking on a pending promise or exposing a distinct redirected outcome avoids all three — and future M1/M2 actions built on the same `callAction` pattern will inherit this.)
- **What to check:** Check `src/lib/call-action.ts` (how it handles `undefined` / `NEXT_REDIRECT`) and `src/lib/auth/session.ts` (whether `requireUser()` calls `redirect("/sign-in")`).
- **Confidence:** Medium

---

### 5. `src/components/new-notebook-button.tsx:10-16` & `src/app/actions/notebooks.ts:60-65` — `createNotebookAction` throws unhandled errors with no `error.tsx` boundary

- **What is wrong:** Every other notebook mutation returns `ActionResult` and is wrapped in `callAction` to show an error toast while keeping the user on the page. `createNotebookAction` is wired directly to `<form action={createNotebookAction}>`, throws on any failure, and there is no `src/app/error.tsx` (or `global-error.tsx`) in this diff.
- **Scenario:** The user clicks **New notebook** on `/` during a transient Postgres outage, network drop, or (in M1+) a per-user quota/limit error. Instead of a toast consistent with rename/delete, the unhandled action rejection crashes the entire `/` page to Next.js's default unstyled error screen ("Application error: a server-side exception has occurred").
- **What to check:** Confirm whether an `error.tsx` / `global-error.tsx` exists outside this diff.
- **Confidence:** High

---

### 6. `src/app/sign-in/sign-in-buttons.tsx:57-73` & `src/components/user-menu.tsx:38-55` — GitHub OAuth callback errors have no `errorCallbackURL` and no UI error handling

- **What is wrong:** Both `signInWithGitHub()` callers pass `callbackURL: "/"` without `errorCallbackURL`, and neither `src/app/sign-in/page.tsx` nor `src/app/page.tsx` reads an `error` query parameter.
- **Scenario:** A signed-out user on `/sign-in` or a guest linking their account from `UserMenu` hits an OAuth failure (denies GitHub consent, GitHub returns an error, or `onLinkAccount` fails). Depending on Better Auth's `onAPIError` config, the browser either lands on Better Auth's unstyled `/api/auth/error` endpoint with no navigation back to the app, or redirects to `/?error=...` where `requireUser()` strips the query string on redirect to `/sign-in` (or `/` ignores it for guests), giving the user zero explanation of why sign-in/linking failed.
- **What to check:** Check `src/lib/auth/server.ts` for `onAPIError.errorURL` configuration.
- **Confidence:** Medium

### Infrastructure

### 1. `.github/workflows/ci.yml:30` (vs `package.json:14`, `bunfig.toml:1-6`, `.oxlintrc.json`) — `bun lint` likely invokes Bun's built-in linter instead of `oxlint`

- **What is wrong:** `ci.yml` invokes `bun check`, `bun lint`, and `bun fmt --check`. Neither `check` nor `fmt` exists in `package.json`, while `bunfig.toml:1-12` configures Bun's built-in `[lint]` (`typeAware = true`, empty `[lint.rules]`) and `[fmt]`. In Bun, built-in subcommands take precedence over `package.json` scripts of the same name (which is why `ci.yml:74,108` and `playwright.config.ts:16` have to write `bun run build`). Calling `bun lint` instead of `bun run lint` therefore risks executing Bun's built-in linter instead of `package.json`'s `"lint": "oxlint --deny-warnings ..."`, bypassing `.oxlintrc.json` completely.
- **Concrete scenario:** A PR adds `dangerouslySetInnerHTML`, `el.innerHTML = ...`, `eval(...)`, `console.log(...)` in `src/app/`, or a `bun:*` import outside `src/lib/db` and `src/lib/storage`. CI runs `bun lint` -> Bun's built-in linter runs with `bunfig.toml`'s default/empty rules -> CI passes green and every security and Bun-isolation guardrail in `.oxlintrc.json` is silently unenforced.
- **What to check:** Run `bun lint --help` vs `bun run lint` on Bun 1.4.5 to confirm precedence, switch CI (and `.githooks/*`, if applicable) to `bun run lint`, and remove the dead `[lint]` block in `bunfig.toml` if `oxlint` is the intended linter.
- **Confidence:** Medium (cannot execute Bun 1.4.5 from the diff alone, though `bunfig.toml`'s `[lint]` section alongside `bun check`/`bun fmt` strongly implies `bun lint` is a built-in).

---

### 2. `test/preload.ts:10-37` (vs `package.json:10`, `playwright.config.ts:40-53`, `.github/workflows/ci.yml:57-61`) — `bun test` leaks `.env`/`.env.local` locally and diverges from CI

- **What is wrong:** `bun e2e` explicitly isolates itself from developer env files (`--no-env-file` in `package.json:10` plus explicit overrides in `playwright.config.ts:42-53`). `bun test` does neither: Bun auto-loads `.env` and `.env.local` before `test/preload.ts` runs, `test/preload.ts` only overrides `DATABASE_URL` (after reading `process.env.DATABASE_URL` as `serverUrl`), and `ci.yml:57-61` sets only `DATABASE_URL`.
- **Concrete scenario:**
  1. A developer has `.env` or `.env.local` with `STORAGE_DIR=./.data/files`, a real `SENTRY_DSN`, a non-`5433` `DATABASE_URL` (e.g., `laptoplm-postgres` from `.env.example` or a tunneled DB), or M1 LLM/Docler credentials. `bun test` inherits them, creating/dropping `laptoplm_test_*` on the wrong server, writing/deleting files in dev `STORAGE_DIR`, sending test exceptions to Sentry, or hitting live external services in M1.
  2. Conversely, an M0/M1 test that reads `BETTER_AUTH_SECRET`, `STORAGE_DIR`, `GITHUB_CLIENT_ID`, or M1 provider keys passes locally via `.env.local` and fails in CI (`ci.yml:57-61`), where only `DATABASE_URL` is set.
- **What to check:** `src/lib/env.ts` and `.env.example` to see which variables throw when unset vs default, and align `test/preload.ts` with `playwright.config.ts` (including a per-run temp `STORAGE_DIR` and `SENTRY_DSN=""`).
- **Confidence:** High.

---

### 3. `compose.yml:89-99` + `scripts/deploy.sh:65-90` — No health verification for `laptoplm-worker` on deploy

- **What is wrong:** `laptoplm-worker` has no `healthcheck` in `compose.yml`, and `scripts/deploy.sh:68-90` only polls `https://laptoplm.phil65.cloud/api/health` (served by `laptoplm-app`). `docker compose up -d --build --wait` treats a service without a healthcheck as ready the moment the container enters `running`, before Bun has finished booting `src/worker/index.ts`.
- **Concrete scenario:** In M1 (ingestion jobs), a deploy introduces a startup crash in `laptoplm-worker` (e.g. missing `DOCLER_URL` / embedding API key in `/opt/laptoplm/.env`, bad import, or DB error). `docker compose up -d --build --wait` exits 0 once the container starts, `deploy.sh` confirms `laptoplm-app`'s `/api/health` returns the new commit and prints `deploy: live`, while `laptoplm-worker` silently crash-loops under `restart: unless-stopped` and all uploaded sources stay stuck pending.
- **What to check:** `src/worker/index.ts` to see whether it exposes a liveness signal (e.g., heartbeat file or lightweight health probe) that `compose.yml` can check, or verify `laptoplm-worker` stays running in `deploy.sh`.
- **Confidence:** High.

---

### 4. `.github/workflows/ci.yml:47,89` + `compose.dev.yml:15` (vs `compose.yml:48-51`) — Postgres healthchecks allow premature readiness during `initdb`

- **What is wrong:** `compose.yml:48-51` explicitly notes that `pg_isready` must check over TCP (`-h 127.0.0.1`) against the target DB (`-d ${POSTGRES_DB:-laptoplm}`), because during `initdb` Postgres starts a temporary server on the Unix socket only. However, `ci.yml:47` (`test`) and `ci.yml:89` (`e2e`) run `pg_isready -U postgres` (missing both `-h 127.0.0.1` and `-d laptoplm`), and `compose.dev.yml:15` runs `pg_isready -U postgres -d laptoplm` (missing `-h 127.0.0.1`).
- **Concrete scenario:** Every CI `test`/`e2e` job starts a fresh `pgvector/pgvector:pg18` container. When the healthcheck fires during `initdb`'s temporary Unix-socket startup, `pg_isready -U postgres` returns 0 over the socket before the real server restarts on TCP port 5432 or finishes creating `laptoplm`. `bun test` / `bun e2e` then connects to `127.0.0.1:<port>/laptoplm` and fails intermittently with `ECONNREFUSED` or `database "laptoplm" does not exist`.
- **Confidence:** High.

---

### 5. `playwright.config.ts:42-53` + `scripts/e2e.ts:62-78` — Shared, uncleaned E2E `STORAGE_DIR` and fragile `.env*` shadowing

- **What is wrong:** `scripts/e2e.ts` creates and drops a unique database (`laptoplm_e2e_<uuid>`) and picks a free port per run, but `playwright.config.ts:44` hardcodes `STORAGE_DIR: "./.data/e2e-files"` and never creates a per-run temp directory or removes it in `scripts/e2e.ts`'s `finally` block. In addition, because `bun run start` (`next start`) still auto-loads `.env`, `.env.local`, and `.env.production*`, isolation depends on `playwright.config.ts:42-53` manually listing every variable from `src/lib/env.ts`.
- **Concrete scenario:** Once M1 adds source file uploads, files uploaded during E2E accumulate in `./.data/e2e-files` across runs and retries (and collide if two local E2E runs execute concurrently), potentially masking missing-file bugs or filling disk. Likewise, adding an M1 env var (e.g. `DOCLER_URL` or an LLM API key) to `src/lib/env.ts` and `.env.local` without adding it to `playwright.config.ts` silently leaks live credentials into local E2E runs.
- **Confidence:** High.

---

### 6. `scripts/e2e.ts:31-45` + `.github/workflows/ci.yml:12-14` — `SIGINT` is swallowed on non-TTY cancellation and `SIGTERM` only signals `bunx`

- **What is wrong:** `scripts/e2e.ts:40` sets `process.on("SIGINT", () => {})` assuming `SIGINT` always arrives via terminal Ctrl-C to the entire process group. When `SIGINT` is sent directly to the script PID (as GitHub Actions does first on job cancellation under `concurrency.cancel-in-progress: true`), it is ignored rather than forwarded to Playwright. When `SIGTERM` follows (`scripts/e2e.ts:41`), `child.kill("SIGINT")` signals `bunx` rather than the child's process group (`detached: true` + `process.kill(-child.pid, "SIGINT")`).
- **Concrete scenario:** A push to a PR cancels an in-progress `e2e` job on the self-hosted runner. The runner sends `SIGINT` to `bun e2e` (ignored for ~7.5s), then `SIGTERM` (leaving ~2.5s before `SIGKILL`). `SIGKILL` terminates `scripts/e2e.ts` before Playwright stops `next start`/Chromium and before `finally` runs `dropDatabase`, risking an orphaned `next start` process on the self-hosted server and a leaked `laptoplm_e2e_*` database.
- **What to check:** Whether `bunx` forwards `SIGINT` to Playwright's process tree on Linux, and whether `dropDatabase` in `src/lib/db/admin.ts` uses `DROP DATABASE ... WITH (FORCE)` so a slow-exiting server connection does not cause cleanup to fail.
- **Confidence:** Medium.

---

### 7. `compose.yml:17-19,60,69,90` + `scripts/deploy.sh:65` — Three services concurrently build into the same `laptoplm:local` image tag

- **What is wrong:** `laptoplm-migrate`, `laptoplm-app`, and `laptoplm-worker` all inherit `image: laptoplm:local` and `build: .` via `x-image`. Running `docker compose up -d --build` in `scripts/deploy.sh:65` instructs Compose to build all three services in parallel into the same tag.
- **Concrete scenario:** On a deploy to `phil65.cloud` (which shares resources with Postgres, worker, Contexter, and the CI runner), `docker compose up -d --build` runs three concurrent context uploads / builds / image exports targeting `laptoplm:local`, risking unnecessary memory/CPU spikes or concurrent image-export tag races depending on the server's Docker Compose / BuildKit configuration. Building once (`docker compose build laptoplm-app && docker compose up -d --no-build --wait`, or keeping `build: .` on one service with `pull_policy: never` on the other two) avoids this cleanly.
- **What to check:** `docker compose version` and `COMPOSE_BAKE` behavior on `phil65-cloud`.
- **Confidence:** Medium.

---

### 8. `.github/workflows/ci.yml:28-29` + `tsconfig.json:30-37` — `checks` runs `bun check` without generating `.next/types`

- **What is wrong:** `tsconfig.json:34-35` includes `.next/types/**/*.ts` and `.next/dev/types/**/*.ts`, which exist locally after `bun dev` or `bun run build`. In `ci.yml`, `checks` runs `bun check` on a clean checkout without running `bunx next typegen` first (build runs in a separate job).
- **Concrete scenario:** In M1, a developer adds a route handler or page using Next.js 16's generated route types (`PageProps<'/...'>`, `LayoutProps<'/...'>`, `RouteContext<'/api/...'>`) or typed routes. `bun check` passes locally where `.next/types/` is populated, then fails in CI's `checks` job because `.next/types/` does not exist there.
- **What to check:** Whether `next-env.d.ts` is committed and references `.next/types`, and whether `bunx next typegen` should run before `bun check` in `checks`.
- **Confidence:** Medium.
