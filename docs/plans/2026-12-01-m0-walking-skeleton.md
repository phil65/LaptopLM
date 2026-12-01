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
- Only `src/lib/db` and `src/lib/storage` may import `bun` or use `Bun.*`.
- UI strings in English, no i18n.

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
Dockerfile
Caddyfile.laptoplm             the Caddy site (copied to the server)
scripts/deploy.sh
.github/workflows/ci.yml
drizzle.config.ts
drizzle/                       generated migrations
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
    env.ts                     Zod-validated environment
    db/index.ts                Drizzle client (Bun.sql); the only db entry point
    db/schema.ts               our tables + Better Auth's
    db/migrate.ts              runs migrations (the compose `migrate` service)
    storage/index.ts           put/get/delete by opaque key (Bun.file)
    auth/server.ts             betterAuth({...})
    auth/client.ts             createAuthClient with anonymous plugin
    auth/session.ts            requireUser()
    auth/link.ts               moveGuestData(fromUserId, toUserId)
    notebooks/access.ts        requireNotebook(userId, id)
    notebooks/queries.ts       listNotebooks, createNotebook, ...
  worker/index.ts              M0: a loop that logs and sleeps (M1 fills it)
  proxy.ts                     redirects signed-out users to /sign-in
test/
  helpers/db.ts                a fresh database per test file
e2e/
  guest-notebook.spec.ts
playwright.config.ts
```

---

### Task 0.1: Scaffold

**Files:** everything at the root above, `src/app/layout.tsx`, `src/app/page.tsx`
(a placeholder), `src/components/ui/*`, `AGENTS.md`, `.githooks/pre-commit`.

- [ ] Create the app in the existing repository root with Bun
      (`bun create next-app` with TypeScript, App Router, Tailwind, `src/`,
      no ESLint) and move it into place if it needs an empty directory. Keep
      README.md and `docs/`.
- [ ] Scripts in `package.json`: `dev` (`bun --bun next dev`), `build`,
      `start` (`bun --bun next start`), `worker` (`bun src/worker/index.ts`),
      `check` (`bun check`), `test` (`bun test test src`), `e2e`
      (`bunx playwright test`), `db:generate`, `db:migrate`, `hooks`
      (`git config core.hooksPath .githooks`, also run from `prepare`).
- [ ] `bunfig.toml`: `bun lint --init` and `bun fmt --init`, then set
      `typeAware = true` for lint and print width 90 for fmt. Check what each
      created; keep the defaults otherwise.
- [ ] shadcn/ui: init (components in `src/components/ui`), add `button`,
      `card`, `input`, `dialog`, `dropdown-menu`, `sonner`, `skeleton`,
      `checkbox`, `scroll-area`, `tabs`, `tooltip`. Dark mode with
      `next-themes`.
- [ ] `.githooks/pre-commit`: `bun lint --staged && bun fmt --staged && bun check`.
- [ ] `AGENTS.md` (the coordinator writes it with this task; content below).
- [ ] Verify: `bun dev` serves the placeholder; `bun check`, `bun lint`,
      `bun fmt --check` pass; a commit runs the hook.

`AGENTS.md` content (short; the spec holds the reasons):
- What LaptopLM is, where the spec, plans and reviews live.
- Stack and commands (the scripts above).
- Rules: Bun APIs only in `db` and `storage`; read the library docs in
  `node_modules` before using an API; Zod for input; every notebook access
  through `requireNotebook`; untrusted content rules from the spec's Security
  section; English UI; comments say why.
- Roles and reviews: coordinator, Opus implementers (effort high), Gemini Neon
  reviews (per task with logic, per milestone), the final multi-agent
  security review; reports in `docs/reviews/` with each finding's outcome.
- Commits: Conventional Commits, small; the coordinator commits.

### Task 0.2: Database module (R)

**Files:** `compose.dev.yml`, `drizzle.config.ts`, `src/lib/env.ts`,
`src/lib/db/index.ts`, `src/lib/db/schema.ts`, `src/lib/db/migrate.ts`,
`test/helpers/db.ts`, `test/db.test.ts`, `.env.example`.

- [ ] `compose.dev.yml`: `pgvector/pgvector:pg18` on `127.0.0.1:5433`
      (5432 may be taken), a named volume, `POSTGRES_PASSWORD=dev`.
- [ ] `src/lib/env.ts`: Zod schema for the environment, parsed once;
      `DATABASE_URL` required; the rest added by later tasks.
- [ ] `src/lib/db/index.ts`: `drizzle` from `drizzle-orm/bun-sql` with
      `new SQL(env.DATABASE_URL)` from `bun`; export `db` and the schema.
- [ ] `schema.ts`: enable `vector` in the first migration
      (`CREATE EXTENSION IF NOT EXISTS vector`, a custom migration); tables
      come with their tasks.
- [ ] `migrate.ts`: Drizzle's migrator for bun-sql (`drizzle-orm/bun-sql/migrator`),
      exits 0 on success; used by `bun db:migrate` and by the compose
      `migrate` service (no drizzle-kit at run time).
- [ ] `test/helpers/db.ts`: creates a database `test_<random>` from a
      template, migrates it, returns a `db` bound to it, drops it in
      `afterAll`. Tests never share a database.
- [ ] Test first (`test/db.test.ts`): the helper's database has the
      `vector` extension (`SELECT extname FROM pg_extension`).
- [ ] Verify: `docker compose -f compose.dev.yml up -d`, `bun db:migrate`,
      `bun test test/db.test.ts`.

### Task 0.3: Storage module (R, ∥ 0.4)

**Files:** `src/lib/storage/index.ts`, `src/lib/storage/index.test.ts`.

- [ ] Interface: `put(data: Blob | Uint8Array | ReadableStream, opts: { contentType })`
      returns `{ key, size }`; `get(key)` returns `{ stream, size, contentType }`
      or `null`; `remove(key)`. Keys are server-made (`crypto.randomUUID()`
      plus an extension from the content type); a key that doesn't match
      `^[0-9a-f-]{36}\.[a-z0-9]+$` is refused (no path traversal).
- [ ] Root from `env.STORAGE_DIR` (default `./.data/files`).
- [ ] Tests first: round trip; missing key gives `null`; `../etc/passwd`
      and other bad keys throw; `remove` of a missing key is fine.

### Task 0.4: Auth (R, ∥ 0.3)

**Files:** `src/lib/auth/server.ts`, `client.ts`, `session.ts`, `link.ts`,
`src/app/api/auth/[...all]/route.ts`, `src/app/sign-in/page.tsx`,
`src/proxy.ts`, schema additions, tests `src/lib/auth/link.test.ts`.

- [ ] Better Auth with the Drizzle adapter (`provider: "pg"`), schema from
      the Better Auth CLI (`bunx @better-auth/cli generate`) into
      `schema.ts`, then `bun db:generate`.
- [ ] Plugins: `anonymous({ onLinkAccount })`, `nextCookies()`. Social
      provider GitHub from `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`.
      `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` in `env.ts`.
- [ ] `onLinkAccount({ anonymousUser, newUser })` calls
      `moveGuestData(anonymousUser.user.id, newUser.user.id)`: one
      transaction that sets the owner of the guest's notebooks (later also
      usage and queued jobs: leave a comment listing them) to the new user.
      The anonymous user is then deleted by the plugin (default kept).
- [ ] Rate limit: Better Auth's `rateLimit` with a custom rule for
      `/sign-in/anonymous` (5 per hour per IP; read the docs for the option
      name and how it gets the client IP behind Caddy: trust
      `X-Forwarded-For` only from the proxy).
- [ ] `session.ts`: `requireUser()` for server components and actions
      (redirects to `/sign-in` without a session).
- [ ] `proxy.ts`: signed-out requests to anything but `/sign-in`, `/api/auth`
      and `/api/health` go to `/sign-in` (a cookie check only; pages still
      call `requireUser`).
- [ ] Sign-in page: product name and one line, "Try as guest" (primary),
      "Sign in with GitHub".
- [ ] Tests first (`link.test.ts`, with the test database): a guest's
      notebooks belong to the new user after `moveGuestData`; another user's
      notebooks are untouched; it runs in one transaction (a failure leaves
      everything as it was).

### Task 0.5: Notebooks (R)

**Files:** schema (`notebook`), `src/lib/notebooks/access.ts`, `queries.ts`,
`src/app/actions/notebooks.ts`, `src/app/page.tsx`,
`src/app/notebooks/[id]/page.tsx`, `src/components/notebook-card.tsx`,
`src/components/new-notebook-button.tsx`, tests next to the lib files.

- [ ] Table `notebook`: `id` uuid (random), `owner_id` (FK to user,
      `ON DELETE CASCADE`), `title` (default "Untitled notebook"), `emoji`
      (default 📓), `created_at`, `updated_at`; index on `owner_id`.
- [ ] `requireNotebook(userId, id)`: the notebook if it belongs to the user,
      else throws `NotFound` (404: never reveal that it exists).
- [ ] Actions (Zod-validated): create (returns id), rename, change emoji,
      delete; each uses `requireUser` and `requireNotebook`.
- [ ] Home: header (logo 💻 LaptopLM, user menu with sign out and "Sign in
      with GitHub" for guests), "New notebook", a grid of cards (emoji,
      title, date, "0 sources"), an empty state.
- [ ] Notebook page: header with editable title, three columns ("Sources",
      "Chat", "Studio") with empty states.
- [ ] Tests first: user B gets `NotFound` for A's notebook (read, rename,
      delete); listing returns only one's own notebooks, newest first.

### Task 0.6: Container (R)

**Files:** `Dockerfile`, `compose.yml`, `src/app/api/health/route.ts`,
`src/worker/index.ts`, `.dockerignore`.

- [ ] `Dockerfile`: multi-stage on `oven/bun:1.4`; install, `bun run build`
      (Next.js `output: "standalone"` if it works on Bun, else the full
      build); runtime stage with ffmpeg (`apt-get install -y --no-install-recommends ffmpeg`),
      non-root user, `CMD ["bun", "--bun", "server.js"]` or `next start`.
- [ ] `compose.yml`: `postgres` (pgvector pg18, volume, healthcheck),
      `migrate` (same image, `bun src/lib/db/migrate.ts`, `restart: "no"`),
      `app` (port `127.0.0.1:3100:3000`, healthcheck on `/api/health`,
      `depends_on: migrate: condition: service_completed_successfully`),
      `worker` (same image, `bun src/worker/index.ts`, same depends_on), a
      volume `files` at `/data/files` for app and worker. External networks
      `docler_default` and `rustrak_default` for app and worker. Secrets from
      `.env` next to it.
- [ ] `/api/health`: 200 with `{ ok: true }` when a `SELECT 1` works, else
      503.
- [ ] Worker stub: logs "worker up" and sleeps; exits cleanly on SIGTERM.
- [ ] Verify locally: `docker compose build`, then up with a local `.env`
      (networks: create the two external ones locally with
      `docker network create` for the test), `curl localhost:3100/api/health`.

### Task 0.7: CI (∥ 0.6)

**Files:** `.github/workflows/ci.yml`.

- [ ] One workflow on push and pull request, `runs-on: [self-hosted, laptoplm]`.
      Jobs: `checks` (`bun install --frozen-lockfile`, `bun check`,
      `bun lint`, `bun fmt --check`), `test` (a Postgres service container
      pgvector pg18, `bun db:migrate`, `bun test`), `build` (`bun run build`).
      E2E joins in task 0.9.
- [ ] The coordinator, with the owner's OK: on phil65.cloud, a user
      `ghrunner-laptoplm` in group `docker`, the runner in
      `/opt/gh-runner-laptoplm`, registered for `phil65/LaptopLM` only
      (token via `gh api -X POST repos/phil65/LaptopLM/actions/runners/registration-token`),
      labels `self-hosted,laptoplm`, installed as a service. Bun installed
      for that user.

### Task 0.8: Deploy (coordinator, with the owner's OK)

- [ ] `/opt/laptoplm`: a clone (deploy key, read-only) and `.env` (mode 600):
      `DATABASE_URL`, `POSTGRES_PASSWORD`, `BETTER_AUTH_SECRET`
      (`openssl rand -hex 32`), `BETTER_AUTH_URL`, the GitHub OAuth pair
      (the owner fills it in), `GEMINI_API_KEY` (the owner), `DOCLER_URL`
      (`http://docler:9090`) and `DOCLER_API_TOKEN` (taken from docler's
      environment on the server), `SENTRY_DSN`.
- [ ] Rustrak: create project `laptoplm` (rustrak MCP), its DSN with host
      `rustrak:8080`. Error reporting on the server side only: check whether
      `@sentry/nextjs` works on the Bun runtime (else `@sentry/bun` in
      `instrumentation.ts`); a deliberate test error shows up in Rustrak.
- [ ] Caddy: `Caddyfile.laptoplm` (`laptoplm.phil65.cloud { reverse_proxy 127.0.0.1:3100 }`)
      to `/etc/caddy/sites/laptoplm.phil65.cloud.caddy`, `caddy validate`,
      `systemctl reload caddy`.
- [ ] `scripts/deploy.sh` (run locally): ssh to `phil65-cloud`,
      `git -C /opt/laptoplm pull --ff-only`, `docker compose up -d --build`,
      wait for the app's healthcheck, print the commit that's live.
- [ ] Verify: `https://laptoplm.phil65.cloud/api/health` is 200 over TLS;
      sign in as guest, create a notebook.

### Task 0.9: E2E

**Files:** `playwright.config.ts`, `e2e/guest-notebook.spec.ts`, CI job.

- [ ] Playwright against a production build (`bun run build && bun start`)
      with its own database.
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
