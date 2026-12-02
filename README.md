# LaptopLM

LaptopLM is a NotebookLM clone: you add sources (PDFs, Office files, images, web
pages, pasted text), chat with them and get answers with citations down to the
page and passage, keep notes, and generate study material and media from them:
reports, an audio overview, a narrated video, a mind map, quizzes, flashcards, an
infographic, a slide deck and a data table. It was built in about a day as a job
application task, by coding agents under one coordinating Claude session; how it
was built is part of the deliverable (below).

**Live:** https://laptoplm.phil65.cloud ("Try as guest" is one click). Three
example notebooks sit at the top of the home page, ready to read without spending
a model call: Everlast AI, the EU AI Act, and "Cloning software in the age of AI",
whose sources include this repository's own spec and reviews (source lists in
[`docs/research/example-notebooks/`](docs/research/example-notebooks/)).
"Make a copy" turns one into your own notebook.

## Features

- **Sources of every kind:** PDF, Word and PowerPoint files (converted with OCR by
  docler), PNG, JPEG and WebP images, several URLs at once, pasted text. Each source
  gets a summary, topic chips and suggested questions; the notebook gets an overall
  summary and a title. Failures say why ("URL not reachable", "PDF has no text").
- **Chat with citations:** the model searches the ticked sources itself (a search
  tool it may call several times), answers with numbered markers, and each marker
  becomes a chip: hover shows the passage with its page ("p. 17 (PDF p. 23)"), a
  click opens the source in the left column, scrolled to the passage and
  highlighted. Invented markers are dropped before the answer is stored. Answers
  can be saved as notes.
- **Notes:** written by hand in a Markdown editor, saved from the chat, or made by
  the studio. As in NotebookLM they stay apart from the sources: unticked when
  made, a note ticked on purpose is searched like a source.
- **Studio** (every output takes a "customize" instruction):
  - reports: FAQ, study guide, briefing doc, timeline, or a format you describe,
    streamed into a note with citations;
  - audio overview: two hosts (Deep Dive, Critique, Debate) or one (Brief), short
    or default length, English or German, with a player and transcript;
  - video overview: narrated slides joined into an MP4;
  - mind map (click a node to ask the chat about it), quiz with hints and a score,
    flashcards that flip (keyboard too), infographic (an image from a structured
    brief), presentation (Marp slides as PDF, PPTX and PNGs), data table (columns
    you describe, cells with citations, sortable, CSV download).
- **Accounts and limits:** guests and GitHub sign-in (a guest who signs in keeps
  their notebooks), a daily model budget shared fairly, quotas and rate limits.
- Three columns that collapse, tabs on a phone, light and dark mode.

## Stack

| Concern                                     | Choice                                                                                                         | Why                                                                                                                                                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Runtime, packages, tests, types, formatting | Bun 1.4 (lint: oxlint until Bun ships its own)                                                                 | Agents work in loops of edit, check, test; the faster each check, the sooner a mistake shows. One tool instead of five configs.                                                                        |
| Web                                         | Next.js 16 (App Router), React 19, TypeScript                                                                  | One language and one codebase for UI and API; the owner's daily stack, so it can be explained in depth.                                                                                                |
| UI                                          | Tailwind 4, shadcn/ui (Radix)                                                                                  | Accessible primitives, light and dark mode, little code of our own.                                                                                                                                    |
| Database                                    | PostgreSQL 18 with pgvector, Drizzle on `Bun.sql`                                                              | Vectors, full text and the job queue in one database. Exact vector scans: per notebook the data is small, and an approximate index can drop filtered rows.                                             |
| Background jobs                             | A `job` table in Postgres (leases, retries, deduplication, owners take turns)                                  | No extra service; a job is enqueued in the same transaction as the row it works on.                                                                                                                    |
| Auth                                        | Better Auth: guests and GitHub                                                                                 | Self-hosted, no vendor account; reviewers are in with one click, GitHub shows real accounts.                                                                                                           |
| Models                                      | AI SDK 7; Gemini models, served through OpenRouter (language, embeddings, images); speech from Gemini directly | Gemini is cheap, has a long context for whole sources and two-speaker speech (it's what NotebookLM runs on). OpenRouter bills the same models without the Gemini free tier's limits; it has no speech. |
| Retrieval                                   | A search tool for the model, hybrid search (vectors + full text, Reciprocal Rank Fusion)                       | The model can search several times and rephrase; full text finds the exact names and numbers embeddings miss.                                                                                          |
| Documents                                   | docler-api (the owner's library)                                                                               | Already running on the server: PDF, Office and images to Markdown with OCR and page numbers for citations, no per-page cost.                                                                           |
| Slides, video                               | Marp (HTML off), ffmpeg                                                                                        | The model writes only Markdown, which can't run code; the slide PNGs plus speech per slide make the video overview, as NotebookLM's is.                                                                |
| Mind map, quiz, flashcards                  | markmap; our own components                                                                                    | Structured output in, an interactive view out; nothing heavy to install.                                                                                                                               |
| Errors, traces                              | Rustrak (Sentry protocol)                                                                                      | Already running on the server; model calls show as agent runs, without prompts unless switched on.                                                                                                     |
| Hosting, CI                                 | Docker Compose on the owner's server behind Caddy; GitHub Actions on a self-hosted runner there                | No cost per request, no time limits for long jobs, no Actions minutes, warm caches. The price: the repository stays private.                                                                           |

The reasons in full, with what was considered instead:
[the spec's Decisions table](docs/specs/2026-12-01-laptoplm-design.md#decisions).

![Software: the modules under src/lib, the job queue and the metered model wrapper](docs/diagrams/software.svg)

Every model call goes through `src/lib/ai`, which reserves its estimated cost
against the daily budget before the call and settles it with the real usage after
(`src/lib/usage`); a test fails if any other module calls a model.
([interactive version](docs/diagrams/software.html), open locally)

## Running it locally

Needs Bun 1.4.5, Docker (for Postgres), and for audio, video and slides `ffmpeg`
and Chromium (`chromium-headless-shell` or Chrome) on the path.

```bash
bun install
docker compose -f compose.dev.yml up -d      # Postgres 18 + pgvector on 127.0.0.1:5433
cp .env.example .env.local
```

In `.env.local`, set `BETTER_AUTH_SECRET` (`openssl rand -hex 32`) and either
`AI_MOCK=1` (deterministic mock models, no keys, nothing spent) or real keys
(`GEMINI_API_KEY`, and with `LANGUAGE_PROVIDER=openrouter` also
`OPENROUTER_API_KEY`). `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` must not be
empty; without a GitHub OAuth app (callback
`http://localhost:3000/api/auth/callback/github`) any placeholder will do, and
guest sign-in still works. PDF and Office files need a docler-api instance
([phil65/docler](https://github.com/phil65/docler); its `compose.yml` runs one on
port 8000): set `DOCLER_URL=http://localhost:8000`. Pasted text, web pages and
images work without it.

```bash
bun db:migrate
bun dev                 # http://localhost:3000
bun worker              # in a second terminal: ingestion and the studio jobs
bun run seed:examples   # optional: the example notebooks (needs the worker running)
```

## Tests and checks

```bash
bun check               # types
bun lint                # oxlint, with the architecture and security rules
bun fmt --check
bun test                # unit and integration; creates and drops its own database
bunx playwright install --only-shell chromium   # once
bun e2e                 # Playwright against a production build, the worker, mock models
```

The pre-commit hook runs lint, format and the type check; CI runs all of the
above plus the build on every push. At the end of the security fixes (`431131f`):
2,002 unit and integration tests in 117 files and 54 E2E tests in 18 files. A
rule a check can enforce is a check: Bun APIs only behind `db` and `storage`, no
HTML sinks or `eval`, no Next.js imports in worker code, every E2E test fails on a
Content Security Policy violation ([AGENTS.md](AGENTS.md#guardrails)).

## Deployment

![Infrastructure: phil65.cloud with Caddy and the compose project; OpenRouter, Gemini and GitHub outside](docs/diagrams/infrastructure.svg)

One server, `phil65.cloud`: Caddy terminates TLS and proxies to the app; the
compose project `laptoplm` runs the app and the worker from one image (ffmpeg and
Chromium in it), Postgres with pgvector, and a one-shot migration service that
the others wait for. The worker reaches the owner's existing docler over its
Docker network; app and worker report to Rustrak, and so do browsers, through
the app (a Sentry tunnel). `scripts/deploy.sh` deploys
only a pushed `origin/main`, builds once, waits for the services to be healthy and
for `/api/health` to report the new commit. Secrets live in the server's `.env`
(see [`.env.example`](.env.example) and [`compose.yml`](compose.yml)).
([interactive version](docs/diagrams/infrastructure.html))

## How this was built

All five diagrams on one page: **https://phil65.github.io/LaptopLM/** (GitHub Pages; only `docs/diagrams/` is published), or [`docs/diagrams/index.html`](docs/diagrams/index.html) locally.

![How it was built: owner, coordinator, implementers in worktrees, Gemini review, checks, merge, deploy](docs/diagrams/how-it-was-built.svg)

The owner talked only to the **coordinator**, a Claude Code session (Opus 5.5,
effort high). It wrote the spec and the plans, a brief per task, dispatched the
implementers, reran every check itself (a report is a claim), triaged review
findings, committed, pushed and deployed, and brought the owner's decisions to the
owner. **Implementers** were Claude Opus subagents, one task each, test first,
several in parallel, each in its own git worktree, merged back into `main` right
after their review (trunk-based: no pull requests, the review before each commit,
the hook and CI are the safety). **Gemini 4 Neon**, a model from another family
with other blind spots, reviewed the spec and each plan before any code, every
task with logic, and every milestone. Every finding was checked before it was
fixed or rejected; each review is a file in [`docs/reviews/`](docs/reviews/) with
its outcome table. Checks were judged by exit codes, never by the last line of
their output. ([interactive, animated version](docs/diagrams/how-it-was-built.html))

### The numbers

- 220 commits from 2026-12-01 15:38 to 2026-12-02 10:23 (CET), about 19 hours,
  in 8 milestones (M0 to M7) of about 50 tasks.
- 58 reviews in `docs/reviews/` (spec, plans, tasks, milestones, the security
  review and its fixes), with about 500 findings: about 390 fixed, each code fix
  with a test that failed before it; about 40 rejected with evidence (often by
  reading the library's source in `node_modules`); the rest already handled or left
  open on purpose. (Counted from the outcome tables; a finding two reviews share
  counts once.)
- 2,002 unit and integration tests, 54 end-to-end tests.

![Milestones M0 to M7 from git timestamps, with one catch per milestone](docs/diagrams/milestones.svg)

([interactive version](docs/diagrams/milestones.html))

### What the process caught

- **docler's page numbers:** the agent writing the chunker, checking the owner's
  question about page numbers, found that docler (the owner's own library) counted
  page breaks instead of reading them, so every page after a blank one was one too
  low. Fixed in docler itself, released as 2.5.3, deployed.
- **OpenRouter dropped the search results:** it forwards only a JSON object it finds
  in a tool result, so the model saw `{"passages":[1,2]}` instead of the passages
  and invented an answer ("rose by 32 %"). Caught by reading real answers, not by
  tests; text tool results now go as `{"result": text}`.
- **Pages off by one:** the M1 milestone review found that chunks with overlap
  were put on the previous page (every citation would have been a page early), and
  three bypasses of the Markdown sanitizer.
- **Two jobs, one lease:** `claim()` could lease two jobs with one token, because
  Postgres may re-run a `SKIP LOCKED` subquery under `IN (...)`.
- **The budget drained by a delete:** removing a source while it was ingested made
  the rest of its job's model calls nobody's, past the user's daily share; about ten
  rounds would have used up the day's budget for everyone. Five guests from one IP
  could do the same. Jobs now carry their owner, and all guests together have a cap.
- **Availability:** a 100 MB user name through a Better Auth endpoint the app never
  used, a 261 KB PDF that made pdf.js grow to 3 GB, Markdown that took micromark
  minutes. Now: an allowlist of auth endpoints, body caps, and parsers in a child
  process killed past its time or memory limit.
- **Gemini was wrong, and checking showed it:** for example that Better Auth's rate
  limiter isn't atomic, or that `Bun.write` buffers whole files. Rejected with
  evidence rather than "fixed".

### The coordinator's own mistakes

- Started three parallel agents with the harness's worktree isolation, which put
  them into the wrong repository; one noticed, all were stopped before writing
  anything.
- Read `bun test` through `| tail -1`, which hid "1 error between tests": CI was red
  for two pushes until an implementer noticed. Since then: exit codes and
  `fail`/`error` lines, CI watched after every push.
- Wrote the M2 plan on wrong assumptions about AI SDK 7 (citation timing, retries,
  tool output); Gemini's plan review, reading the SDK's source, caught all of it
  before implementation.

### The security review

Before the hand-off (M7), four Claude Opus subagents reviewed one area each (auth
and ownership; untrusted input; what reaches the browser; limits and operations),
most findings proven with a script, a scratch test or a black-box run against a
production build, and Gemini audited the same areas. Results ([`docs/reviews/security/`](docs/reviews/security/)): no critical
findings, **no cross-user access** (a second guest got 404 on every read and write
of the first guest's data, identical to "missing"), **no XSS** (hostile sources and
model output through every renderer: nothing ran, nothing left the origin). The
weak side was availability and cost: 9 high, 4 medium and 10 low findings among the
four reports, about unbounded bodies, slow parsers, budget fairness and the job
queue. They were fixed in four groups, each fix with a test that failed first and
each group's fixes reviewed by Gemini again
([auth](docs/reviews/2026-12-02-m7-security-auth.md),
[input](docs/reviews/2026-12-02-m7-security-input.md),
[output](docs/reviews/2026-12-02-m7-security-output.md),
[limits](docs/reviews/2026-12-02-m7-security-limits.md)). Accepted by the owner:
the self-hosted CI runner, which collaborators with write access can use.

### A cited answer, end to end

![A cited answer: question, chat route, search tool, hybrid search, model, citation check, stored, the chip opens the passage](docs/diagrams/cited-answer.svg)

([interactive version](docs/diagrams/cited-answer.html))

## More

- [The spec](docs/specs/2026-12-01-laptoplm-design.md) (decisions, security, how
  it's built) and [the plans](docs/plans/)
- [docs/STATUS.md](docs/STATUS.md): the state, how the work runs, the full log of
  catches and mistakes
- [docs/research/2026-12-01-notebooklm.md](docs/research/2026-12-01-notebooklm.md):
  the original product, observed before building
- The diagrams are made with archify; their sources are the `.json` files next to
  them in [`docs/diagrams/`](docs/diagrams/)
