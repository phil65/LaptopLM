# M0: walking skeleton, implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use
> superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task by task. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** a guest signs in on `https://laptoplm.phil65.cloud`, creates a
notebook and sees it on the home grid; CI runs green on the self-hosted
runner.

**Architecture:** a Next.js 16 app on the Bun runtime with Better Auth and
Drizzle on Postgres; Bun-only APIs sit behind `src/lib/db` and
`src/lib/storage`. Docker Compose on phil65.cloud behind Caddy; the existing
docler and Rustrak instances are reached over their Docker networks.

**Tech stack (checked 2026-12-01):** Bun 1.4.5, next 16.4.6, react 19.3.1,
tailwindcss 4.3.5, better-auth 1.7.29, drizzle-orm 0.45.4 (`drizzle-orm/bun-sql`),
drizzle-kit 0.31.11, @playwright/test 1.65.1.

**Ground rules for every task**
- Before writing code against a library, read its docs in `node_modules`
  (Next.js 16 ships them in `node_modules/next/dist/docs/`; it renamed
  `middleware` to `proxy`, among other changes). Don't code from memory.
- Test first where there is logic: write the failing test, see it fail, make
  it pass.
- Checks before reporting: `bun check`, `bun lint`, `bun fmt --check`,
  `bun test`. Report what ran and its output; don't commit (the coordinator
  commits).
- Bun's built-ins (`test`, `check`, `lint`, `fmt`) are called directly. No
  `package.json` script may share a built-in's name: Bun runs a script of
  the same name instead of the built-in, so `"check": "bun check"` would call
  itself.
- Only `src/lib/db` and `src/lib/storage` may import `bun` or use `Bun.*`.
- Environment: each area reads and validates its own variables when first
  used (`src/lib/env.ts` exports small getters such as `dbEnv()`,
  `authEnv()`), never at import time, so `next build` and unit tests run
  without secrets.
- UI strings in English, no i18n.
- M0 runs its tasks in order (no parallel tasks): most of them touch the
  schema, `env.ts` or `.env.example`.

---

## File structure after M0

```
AGENTS.md                      agent guide: stack, commands, rules, roles, reviews
README.md
bunfig.toml                    [lint], [fmt], [test] settings
package.json  bun.lock  tsconfig.json  next.config.ts  components.json
.githooks/pre-commit           bun lint --staged, bun fmt --staged, bun check
.env.example                   every variable, no values
compose.dev.yml                Postgres for development and tests
compose.yml                    production: postgres, migrate, app, worker
Dockerfile  .dockerignore
Caddyfile.laptoplm             the Caddy site (copied to the server)
scripts/deploy.sh
scripts/install-hooks.sh       sets core.hooksPath when inside a git checkout
.github/workflows/ci.yml
drizzle.config.ts
drizzle/                       generated migrations
instrumentation.ts             server-side error reporting
src/
  app/
    layout.tsx  page.tsx       home: notebook grid
    sign-in/page.tsx
    notebooks/[id]/page.tsx    three-column shell
    api/auth/[...all]/route.ts
    api/health/route.ts
    actions/notebooks.ts       server actions: create, rename, delete
  components/                  app widgets (notebook-card, new-notebook-button, ...)
  components/ui/               shadcn components
  lib/
    env.ts                     per-area, lazily validated environment
    db/index.ts                Drizzle client (Bun.sql); the only db entry point
    db/schema.ts               our tables + Better Auth's
    db/migrate.ts              runs migrations, closes the pool, exits
    storage/index.ts           put/get/delete by opaque key (Bun.file)
    auth/server.ts             betterAuth({...})
    auth/client.ts             createAuthClient with anonymous plugin
    auth/session.ts            requireUser()
    notebooks/access.ts        requireNotebook(userId, id)
    notebooks/queries.ts       listNotebooks, createNotebook, ...
    notebooks/link.ts          moveGuestData(fromUserId, toUserId)
  worker/index.ts              M0: a loop that logs and sleeps (M1 fills it)
  proxy.ts                     redirects signed-out users to /sign-in
test/
  preload.ts                   creates and migrates this run's test database
e2e/
  guest-notebook.e2e.ts        Playwright (not *.test.ts / *.spec.ts: bun test would pick those up)
playwright.config.ts
```

---

### Task 0.1: Scaffold

**Files:** the root files above, `src/app/layout.tsx`, `src/app/page.tsx`
(a placeholder), `src/components/ui/*`, `.githooks/pre-commit`,
`scripts/install-hooks.sh`, `AGENTS.md` (the coordinator writes it).

- [ ] Create the app in the existing repository root with Bun
      (`bun create next-app`: TypeScript, App Router, Tailwind, `src/`, no
      ESLint); move it into place if it needs an empty directory. Keep
      `README.md` and `docs/`.
- [ ] Scripts in `package.json` (no names of Bun built-ins): `dev`
      (`bun --bun next dev`), `build` (`bun --bun next build`), `start`
      (`bun --bun next start`), `worker` (`bun src/worker/index.ts`),
      `e2e` (`bunx playwright test`), `db:generate`, `db:migrate`
      (`bun src/lib/db/migrate.ts`), `prepare` (`sh scripts/install-hooks.sh`).
- [ ] `scripts/install-hooks.sh`: sets `core.hooksPath .githooks` only if
      `git rev-parse --git-dir` succeeds; otherwise exits 0 (Docker builds,
      tarballs).
- [ ] `bunfig.toml`: `bun lint --init` and `bun fmt --init`, then
      `typeAware = true` for lint, print width 90 for fmt; `[test]` with the
      preload `./test/preload.ts` (added in 0.2) and `e2e/` ignored. Check
      each generated section; keep the defaults otherwise.
- [ ] shadcn/ui: init (components in `src/components/ui`), add `button`,
      `card`, `input`, `dialog`, `dropdown-menu`, `sonner`, `skeleton`,
      `checkbox`, `scroll-area`, `tabs`, `tooltip`. Dark mode with
      `next-themes`.
- [ ] `.githooks/pre-commit`: `bun lint --staged && bun fmt --staged && bun check`
      (`fmt --staged` formats the staged files and stages them again).
- [ ] Verify: `bun dev` serves the placeholder; `bun check`, `bun lint`,
      `bun fmt --check` pass; a commit runs the hook.

`AGENTS.md` content (short; the spec holds the reasons): what LaptopLM is and
where spec, plans and reviews live; stack and commands; the ground rules
above; the untrusted-content rules from the spec's Security section; roles
and reviews (coordinator, Opus implementers at effort high, Gemini Neon
reviews per task with logic and per milestone, the final multi-agent
security review, reports in `docs/reviews/` with each finding's outcome);
Conventional Commits, the coordinator commits.

### Task 0.2: Database module (R)

**Files:** `compose.dev.yml`, `drizzle.config.ts`, `src/lib/env.ts`,
`src/lib/db/index.ts`, `src/lib/db/schema.ts`, `src/lib/db/migrate.ts`,
`drizzle/`, `test/preload.ts`, `test/db.test.ts`, `.env.example`.

- [ ] `compose.dev.yml`: `pgvector/pgvector:pg18` on `127.0.0.1:5433`, a
      named volume, `POSTGRES_PASSWORD=dev`.
- [ ] `env.ts`: `dbEnv()` returns `{ DATABASE_URL }`, validated with Zod on
      first call and cached.
- [ ] `db/index.ts`: `getDb()` creates the Drizzle client
      (`drizzle-orm/bun-sql` over `new SQL(url)` from `bun`) on first use;
      `closeDb()` ends the pool. Export the schema too.
- [ ] First migration: `CREATE EXTENSION IF NOT EXISTS vector` (a custom
      drizzle-kit migration). Tables come with their tasks.
- [ ] `migrate.ts`: Drizzle's bun-sql migrator over `drizzle/`, then
      `closeDb()` and `process.exit(0)` (an open pool would keep the process,
      and the compose service, alive); on error exit 1.
- [ ] `test/preload.ts`: one test database per `bun test` run: create
      `laptoplm_test_<random>` on the dev server, migrate it, set
      `DATABASE_URL` to it before any test imports `db`, drop it at the end
      (after `closeDb()`). Tests isolate their data with random IDs, not
      databases.
- [ ] Test first (`test/db.test.ts`): the `vector` extension exists.
- [ ] Verify: `docker compose -f compose.dev.yml up -d`, `bun db:migrate`,
      `bun test`.

### Task 0.3: Storage module (R)

**Files:** `src/lib/storage/index.ts`, `src/lib/storage/index.test.ts`,
`src/lib/env.ts` (`storageEnv()`), `.env.example`.

- [ ] `put(data: Blob | Uint8Array | ReadableStream, { contentType })` returns
      `{ key, size }`; `get(key)` returns `{ stream, size, contentType }` or
      `null`; `remove(key)`. Keys are server-made (`crypto.randomUUID()` plus
      an extension from the content type); a key not matching
      `^[0-9a-f-]{36}\.[a-z0-9]+$` is refused (no path traversal).
- [ ] Root: `STORAGE_DIR` (default `./.data/files`; `/data/files` in the
      container).
- [ ] Tests first: round trip; missing key gives `null`; `../etc/passwd` and
      other bad keys throw; removing a missing key is fine.

### Task 0.4: Auth (R)

**Files:** `src/lib/auth/server.ts`, `client.ts`, `session.ts`,
`src/app/api/auth/[...all]/route.ts`, `src/app/sign-in/page.tsx`,
`src/proxy.ts`, `src/lib/db/schema.ts`, `drizzle/`, `src/lib/env.ts`
(`authEnv()`), `.env.example`, tests next to the files.

- [ ] Better Auth with the Drizzle adapter (`provider: "pg"`). Decide the
      rate-limit storage first (`storage: "database"`, so limits survive
      restarts), then generate the schema with the Better Auth CLI into
      `schema.ts` and `bun db:generate`.
- [ ] Plugins: `anonymous()` (its `onLinkAccount` is wired in 0.5, where the
      notebook table exists), `nextCookies()`. GitHub from
      `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`; `BETTER_AUTH_SECRET`,
      `BETTER_AUTH_URL`.
- [ ] Rate limit: a custom rule for `/sign-in/anonymous`, its limit from
      `GUEST_SIGNINS_PER_HOUR` (default 5; E2E sets a high value). Client IP:
      the `x-forwarded-for` header (Caddy replaces it with the real client
      address, it doesn't pass on a client's own); the app is reachable only
      through Caddy (port bound to 127.0.0.1, not on docler's network).
- [ ] `session.ts`: `requireUser()` for server components and actions
      (redirects to `/sign-in` without a session).
- [ ] `proxy.ts`: Better Auth's `getSessionCookie()` (the cookie is named
      differently over HTTPS); signed-out requests go to `/sign-in`. The
      matcher excludes `/sign-in`, `/api/auth`, `/api/health`, `/_next/*`,
      `/favicon.ico` and other static files. Pages still call
      `requireUser()`: the proxy only checks that a cookie exists.
- [ ] Sign-in page: product name and one line, "Try as guest" (primary),
      "Sign in with GitHub".
- [ ] Tests: the proxy's matcher lets assets and auth routes through and
      redirects `/` without a cookie.

### Task 0.5: Notebooks (R)

**Files:** `src/lib/db/schema.ts` (`notebook`), `drizzle/`,
`src/lib/notebooks/access.ts`, `queries.ts`, `link.ts`,
`src/lib/auth/server.ts` (`onLinkAccount`), `src/app/actions/notebooks.ts`,
`src/app/page.tsx`, `src/app/notebooks/[id]/page.tsx`,
`src/components/notebook-card.tsx`, `src/components/new-notebook-button.tsx`,
tests next to the lib files.

- [ ] Table `notebook`: `id` uuid (random), `owner_id` (FK to user,
      `ON DELETE CASCADE`), `title` (default "Untitled notebook"), `emoji`
      (default 📓), `created_at`, `updated_at`; index on `owner_id`.
- [ ] `requireNotebook(userId, id)`: the notebook if it belongs to the user,
      else throws `NotFound` (404: never reveal that it exists).
- [ ] `moveGuestData(fromUserId, toUserId)`: one transaction that moves the
      guest's notebooks (later milestones add usage and queued jobs: a
      comment lists them). Wire it into `anonymous({ onLinkAccount })`; the
      plugin then deletes the anonymous user (default kept).
- [ ] Actions (Zod-validated): create (returns id), rename, change emoji,
      delete; each uses `requireUser` and `requireNotebook`.
- [ ] Home: header (💻 LaptopLM, a user menu with sign out, and "Sign in with
      GitHub" for guests), "New notebook", a grid of cards (emoji, title,
      date, "0 sources"), an empty state.
- [ ] Notebook page: header with an editable title, three columns
      ("Sources", "Chat", "Studio") with empty states.
- [ ] Tests first: user B gets `NotFound` for A's notebook (read, rename,
      delete); listing returns one's own notebooks, newest first;
      `moveGuestData` moves the guest's notebooks, leaves others', and a
      failure inside leaves everything as it was.

### Task 0.6: Container (R)

**Files:** `Dockerfile`, `.dockerignore`, `compose.yml`,
`src/app/api/health/route.ts`, `src/worker/index.ts`.

- [ ] `Dockerfile` on `oven/bun:1.4`, no `output: "standalone"` (it would
      leave out the worker, `migrate.ts` and `drizzle/`): install with
      `bun install --frozen-lockfile --ignore-scripts`, `bun run build`;
      runtime stage with the app, `node_modules`, `.next`, `src`, `drizzle`;
      ffmpeg (`apt-get install -y --no-install-recommends ffmpeg`); a
      non-root user; `/data/files` created and owned by it.
- [ ] `compose.yml`:
      - `postgres` (pgvector pg18, a volume, healthcheck);
      - `migrate` (`bun src/lib/db/migrate.ts`, `restart: "no"`, waits for
        postgres healthy);
      - `app` (`bun --bun next start`, `127.0.0.1:3100:3000`, healthcheck on
        `/api/health`, network `rustrak_default` besides its own);
      - `worker` (`bun src/worker/index.ts`, networks `docler_default` and
        `rustrak_default`);
      - app and worker: `depends_on: migrate: condition: service_completed_successfully`,
        `env_file: .env` (compose's `.env` alone only feeds `${…}` in the
        YAML), `STORAGE_DIR=/data/files`, the volume `files` at `/data/files`.
- [ ] `/api/health`: 200 `{ ok: true }` when `SELECT 1` works, else 503. It must
      `await connection()` (from `next/server`) first: with Cache Components a GET
      route is prerendered at build time, where there is no database (found in
      task 0.2's review).
- [ ] Worker stub: logs "worker up", sleeps, exits cleanly on SIGTERM.
- [ ] Verify locally: create the two external networks
      (`docker network create docler_default`, `… rustrak_default`), a local
      `.env`, `docker compose up -d --build`, `curl localhost:3100/api/health`.

### Task 0.7: CI

**Files:** `.github/workflows/ci.yml`.

- [ ] On push to `main` and on pull requests (fork PRs stay off, GitHub's
      default for private repositories). `runs-on: [self-hosted, laptoplm]`.
- [ ] Jobs: `checks` (`bun install --frozen-lockfile`, `bun check`,
      `bun lint`, `bun fmt --check`), `test` (Postgres service
      `pgvector/pgvector:pg18` on a random host port: `ports: ["5432"]`,
      `DATABASE_URL` from `job.services.postgres.ports['5432']`; then
      `bun test`), `build` (`bun run build`). The E2E job comes in 0.10.
- [ ] The coordinator, with the owner's OK, on phil65.cloud: user
      `ghrunner-laptoplm` in group `docker`; runner in
      `/opt/gh-runner-laptoplm`, registered for `phil65/LaptopLM` only
      (token: `gh api -X POST repos/phil65/LaptopLM/actions/runners/registration-token`),
      labels `self-hosted,laptoplm`, a service; Bun for that user;
      Playwright's Chromium system packages as root
      (`bunx playwright install-deps chromium`).
- [ ] Known risk (as for Contexter's runner on the same machine): the
      `docker` group is root-equivalent, so a workflow could read the
      server's secrets. Only the owner can trigger workflows: collaborators
      get read access, fork PRs don't run, Bun doesn't run dependencies'
      install scripts unless listed in `trustedDependencies`.

### Task 0.8: Error reporting and deploy scripts (R)

**Files:** `instrumentation.ts`, `src/lib/env.ts` (`SENTRY_DSN`, optional),
`scripts/deploy.sh`, `Caddyfile.laptoplm`, `package.json`.

- [ ] Server-side errors to Rustrak: check whether `@sentry/nextjs` works on
      the Bun runtime, else `@sentry/bun` in `instrumentation.ts`. No DSN, no
      reporting (local development, CI).
- [ ] `Caddyfile.laptoplm`: `laptoplm.phil65.cloud { reverse_proxy 127.0.0.1:3100 }`.
- [ ] `scripts/deploy.sh` (run locally): `set -euo pipefail`; refuses if the
      local `main` isn't pushed; ssh to `phil65-cloud` and there
      `cd /opt/laptoplm && git pull --ff-only && docker compose up -d --build`;
      waits for the app's healthcheck; prints the live commit.

### Task 0.9: Server setup and first deploy (coordinator, with the owner's OK)

- [ ] `/opt/laptoplm`: a clone (read-only deploy key) and `.env` (mode 600):
      `POSTGRES_PASSWORD`, `DATABASE_URL` (`postgres://…@laptoplm-postgres:5432/laptoplm`; the compose service names carry the prefix, see task 0.6's review),
      `BETTER_AUTH_SECRET` (`openssl rand -hex 32`), `BETTER_AUTH_URL`, the
      GitHub OAuth pair and `GEMINI_API_KEY` (the owner fills them in),
      `DOCLER_URL=http://docler:9090` and `DOCLER_API_TOKEN` (from docler's
      environment on the server), `SENTRY_DSN`.
- [ ] Rustrak: project `laptoplm` on phil65.cloud's own instance (the rustrak
      MCP talks to Contexter's, a different server; the owner creates it in the
      dashboard, tailnet `srv2203323…:8443`); its DSN with host `rustrak:8080`.
- [ ] Caddy: `Caddyfile.laptoplm` to
      `/etc/caddy/sites/laptoplm.phil65.cloud.caddy`, `caddy validate`,
      `systemctl reload caddy`.
- [ ] `scripts/deploy.sh`.
- [ ] Verify: `https://laptoplm.phil65.cloud/api/health` is 200 over TLS; sign
      in as guest, create a notebook; a deliberate test error shows up in
      Rustrak.

### Task 0.10: E2E

**Files:** `playwright.config.ts` (`testMatch: "**/*.e2e.ts"`),
`e2e/guest-notebook.e2e.ts`, `.github/workflows/ci.yml`.

- [ ] Playwright against a production build (`bun run build && bun run start`)
      with its own database and `GUEST_SIGNINS_PER_HOUR=1000`.
- [ ] Test: open `/` → redirected to `/sign-in` → "Try as guest" → home →
      "New notebook" → notebook page → rename it → back home, the card shows
      the new title.
- [ ] CI job `e2e` after `build`, with the Postgres service.

---

## GitHub OAuth apps (the owner)

GitHub has no API for OAuth apps. Two prefilled forms; on each, "Register
application", then "Generate a new client secret":

- Production:
  <https://github.com/settings/applications/new?oauth_application%5Bname%5D=LaptopLM&oauth_application%5Burl%5D=https%3A%2F%2Flaptoplm.phil65.cloud&oauth_application%5Bcallback_url%5D=https%3A%2F%2Flaptoplm.phil65.cloud%2Fapi%2Fauth%2Fcallback%2Fgithub>
- Development:
  <https://github.com/settings/applications/new?oauth_application%5Bname%5D=LaptopLM+%28dev%29&oauth_application%5Burl%5D=http%3A%2F%2Flocalhost%3A3000&oauth_application%5Bcallback_url%5D=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fauth%2Fcallback%2Fgithub>

Production's pair goes into `/opt/laptoplm/.env` on the server, development's
into `.env.local` (`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`).

## Milestone end

- [ ] Gemini Neon review over the milestone's range; the report and outcomes
      in `docs/reviews/<date>-m0.md`.
- [ ] Deployed, the E2E green in CI, the overview plan's M0 ticked.
