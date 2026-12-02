<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Working on LaptopLM

LaptopLM is a NotebookLM-style research notebook: sources, chat with
citations, studio texts, an audio overview, notes. It is a prototype for a job
application, built with coding agents; how it is built is part of the
deliverable.

- Spec: `docs/specs/2026-12-01-laptoplm-design.md`. Its Decisions table says
  why things are the way they are; read it before changing a decision.
- Plans: `docs/plans/` (the overview, then one detailed plan per milestone).
- Reviews: `docs/reviews/`, one file per review with each finding's outcome.

## Stack and commands

Bun 1.4 (runtime, packages, tests, type checks, formatting), Next.js 16 (App
Router, Cache Components), React 19, Tailwind 4 with shadcn/ui (Radix),
Postgres 18 with pgvector through Drizzle on `Bun.sql`, Better Auth, the AI SDK
with OpenRouter (language, embeddings, images, web search) and Gemini (speech).

- `bun dev`, `bun run build`, `bun start`; `bun worker` (background jobs).
- Checks: `bun check` (types), `bun lint`, `bun fmt` (`--check` in CI),
  `bun test` (unit and integration), `bun e2e` (Playwright).
- Database: `bun db:generate` (a migration from the schema), `bun db:migrate`.
- `bun lint` is the `lint` script (oxlint) until Bun 1.4.6 ships its built-in
  linter; then the script goes. Otherwise no script may take a Bun
  built-in's name (`test`, `check`, `fmt`): Bun runs the script instead, and
  `"check": "bun check"` would call itself.

## Guardrails

A rule a check can enforce is a check, not only prose here: the checks stop a
mistake when it's made, reviews catch the rest. The pre-commit hook
(`.githooks/pre-commit`) runs `bun lint`, `bun fmt --staged` and `bun check`;
CI runs those, `bun test`, the build and `bun e2e`.

- `bun lint` (`.oxlintrc.json`, each rule's reason next to it): oxlint's
  correctness, suspicious and perf categories as errors, with the TypeScript,
  React (rules of hooks, exhaustive deps), Next.js, import, jsx-a11y and
  unicorn plugins and a few picked rules (`eqeqeq`, no import cycles,
  `import type`). And the architecture and security rules:
  - `bun`, `bun:*` (also `import("bun")`) and `Bun` (also as
    `globalThis.Bun`, `window.Bun`, `self.Bun`, `global.Bun`) only in
    `src/lib/db` and `src/lib/storage` (tests may import `bun:test`);
  - no `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`,
    `insertAdjacentHTML`, `document.write`, `eval`, `new Function`, timers
    with a string literal, `javascript:` URLs;
  - no `console.log` in `src/app`, `src/components`, `src/lib` (`console.error`
    and `warn` are fine; the worker, scripts and `migrate.ts` log).
  - no `next` or `next/*` imports (types are fine) in what the worker loads
    (`src/worker`, `src/lib/jobs`, `ingest`, `ai`, `fetch`, `db`, `storage`
    and a few single files): it runs under plain Bun, where Next's server
    modules break logging.
  - E2E files (`e2e/*.e2e.ts`) take `test` and `expect` from `e2e/fixtures.ts`,
    whose `test` fails on any Content Security Policy violation.
- `bun check` (`tsconfig.json`): `strict`, `noUncheckedIndexedAccess`,
  `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`,
  `verbatimModuleSyntax` (type-only imports are `import type`). Not
  `exactOptionalPropertyTypes` (it fights library types, e.g. next-themes'
  theme into sonner's props) nor `noPropertyAccessFromIndexSignature` (it
  only turns `process.env.X` into `process.env["X"]`).
- `server-only`: modules with secrets, the database, auth, storage or a
  user's data (`env.ts`, `observability.ts`, `db`, `auth/server.ts`,
  `auth/session.ts`, `notebooks/*`, `storage`) start with
  `import "server-only"`, and so does every new one: a client component that
  imports one, even through others, fails the build. Under plain Bun the
  marker throws, so every Bun process that runs server modules outside
  Next.js gets `--preload ./src/bun-preload.ts`, which makes it an empty
  module: the `worker`, `db:migrate` and `e2e` scripts, compose.yml's worker
  and migrate, and `bun test` (`bunfig.toml`). Never `next dev/build/start`,
  where the marker is the guard. A new entry point needs the flag too.
  `db/schema.ts` stays unmarked: drizzle-kit loads it, in Node, without the
  preload.
- A rule wrong for one line: `// oxlint-disable-next-line <rule> -- <why>`,
  never for a whole file.
- Model calls: only through `src/lib/ai`'s helpers (`generateText`, `generateObject`,
  `streamChat`, `streamGenerate`, `embedDocuments`, `embedQuery`, `generateSpeech`),
  which reserve each call against the daily budget and settle it with its usage
  (`src/lib/usage`). `src/lib/usage/bypass.test.ts` fails on a provider package, the
  mock models or an AI SDK call function used anywhere else (tests excepted). A new
  job's calls count to its notebook's owner when its payload names a `notebookId`,
  `sourceId` or `outputId`; a new AI route calls `admitAiRequest` (rate and budget).
- Known gaps, left to reviews: `setTimeout(code)` with a string variable
  (`no-implied-eval` needs type-aware linting for that); `Bun` reached in
  other ways (`globalThis[name]`, an alias of `globalThis`); HTML sinks
  outside the listed ones (`DOMParser`, `Range.createContextualFragment`,
  `iframe.srcdoc`).

## Rules

Those marked (lint) are checked; the rest is on you and the reviews.

- Read a library's docs in `node_modules` before using its API (Next.js 16:
  `node_modules/next/dist/docs/`). Don't code from memory.
- Test first where there is logic.
- Only `src/lib/db` and `src/lib/storage` import `bun` or use `Bun.*`, so the
  app could run on Node if the Bun runtime ever blocks us (lint).
- Environment variables: read and validated per area on first use
  (`src/lib/env.ts`), never at import time, so builds and unit tests run
  without secrets.
- Every model call goes through `src/lib/ai`. `AI_MOCK=1` switches to mock
  models (E2E, local work without a key); it is refused when
  `APP_ENV=production`, which compose sets on the server (not `NODE_ENV`:
  `next start` sets that in E2E runs too).
- The session check (`src/lib/auth/session.ts`): pages and Server Actions call
  `requireUser()`, which redirects to `/sign-in`; route handlers call
  `requireApiUser()` and return the `Response` it gives without a session (a 401
  JSON body, which a client's `fetch` can act on; a redirect it would follow).
  The proxy only sees that a session cookie exists.
- Mutating route handlers (`POST`, `PUT`, `PATCH`, `DELETE`) call
  `requireSameOrigin(request)` first (`src/lib/auth/session.ts`): a 403 for
  another origin (CSRF, defense in depth).
- Every access to a notebook and what's in it goes through
  `requireNotebook(userId, id)`; another user's ID gives 404.
- Sources, and what models make of them, are untrusted: the spec's Security
  section holds the rules (guarded fetch, uploads, prompts, rendering; no raw
  HTML or `eval`: lint).
- Validate input with Zod. UI text in English. Comments say why, not what.
- Playwright files are `e2e/*.e2e.ts` (`*.test.ts` and `*.spec.ts` belong to
  `bun test`).

## Roles and reviews

- The owner talks only to the coordinating Claude session (Opus, effort
  high). It plans, writes task briefs, checks every report (reports are
  claims: rerun the checks, read the diff), triages review findings, commits,
  pushes, deploys, and asks the owner. The full working model, with a
  diagram, is in the spec's "How it's built".
- Claude Opus subagents (effort high) implement one task each. Parallel
  tasks never touch the same files.
- Gemini Neon (`agy`, via the gemini-worker skill) reviews each task's diff
  that has logic before it is committed, and each milestone's range.
- Before going live: a security review by four Claude Opus subagents (effort
  xhigh, one area each), Gemini Neon over the whole code, then
  `/security-review`; one merged report.
- Every review goes to `docs/reviews/<date>-<what>.md` with each finding's
  outcome: fixed, or rejected with the reason.

## Commits

Conventional Commits, small, one task or fix each; the coordinator commits,
straight to `main` (trunk-based, no feature branches or pull requests: the
review before each commit, the hook and CI are the safety; the spec's
Decisions table says why). Parallel agents work in worktrees that are
merged back right after their task.
The pre-commit hook runs lint, format and the type check.
