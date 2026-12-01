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
with Gemini.

- `bun dev`, `bun run build`, `bun start`; `bun worker` (background jobs).
- Checks: `bun check` (types), `bun lint`, `bun fmt` (`--check` in CI),
  `bun test` (unit and integration), `bun e2e` (Playwright).
- Database: `bun db:generate` (a migration from the schema), `bun db:migrate`.
- `bun lint` is the `lint` script (oxlint) until Bun 1.4.6 ships its built-in
  linter; then the script goes. Otherwise no script may take a Bun
  built-in's name (`test`, `check`, `fmt`): Bun runs the script instead, and
  `"check": "bun check"` would call itself.

## Rules

- Read a library's docs in `node_modules` before using its API (Next.js 16:
  `node_modules/next/dist/docs/`). Don't code from memory.
- Test first where there is logic.
- Only `src/lib/db` and `src/lib/storage` import `bun` or use `Bun.*`, so the
  app could run on Node if the Bun runtime ever blocks us.
- Environment variables: read and validated per area on first use
  (`src/lib/env.ts`), never at import time, so builds and unit tests run
  without secrets.
- Every access to a notebook and what's in it goes through
  `requireNotebook(userId, id)`; another user's ID gives 404.
- Sources, and what models make of them, are untrusted: the spec's Security
  section holds the rules (guarded fetch, uploads, prompts, rendering).
- Validate input with Zod. UI text in English. Comments say why, not what.
- Playwright files are `e2e/*.e2e.ts` (`*.test.ts` and `*.spec.ts` belong to
  `bun test`).

## Roles and reviews

- The coordinating Claude session plans, writes task briefs, checks every
  report, runs the checks, commits and pushes, and asks the owner.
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

Conventional Commits, small, one task or fix each; the coordinator commits.
The pre-commit hook runs lint, format and the type check.
