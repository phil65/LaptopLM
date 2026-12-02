# LaptopLM: status and handoff

The working state for whoever picks this up next (a new coordinator session,
or the same one after its context was compressed). Read this first, then
`AGENTS.md`, the spec (`docs/specs/2026-12-01-laptoplm-design.md`, its
Decisions table and "How it's built") and the plans in `docs/plans/`.
Keep it current: update it when a milestone or a decision changes.

Last updated: 2026-12-02, after merging 3.2, 3.4, 5.1 and OpenRouter (`b1dc929`).

## Where things stand

| Milestone | State |
| --- | --- |
| M0 walking skeleton | Done, live, milestone review done |
| M1 sources and ingestion | Done: all tasks, the milestone review (39 findings: server 21 fixed, 2 rejected, 6 already handled; UI 7 fixed, 3 partly, 2 rejected) and its fixes; outcomes in `docs/reviews/2026-12-01-m1-milestone-{server,ui}.md` |
| M2 chat with citations | 2.0 to 2.4 done and pushed; 2.5 (chat UI) committed `fcc240d`, its review fixes running in `main`; then 2.6 (real-model check) and the milestone review |
| M3 notes and reports | 3.1 to 3.4 done and pushed (`b1dc929`); 3.5 studio panel running (worktree `studio-panel`) |
| M4 audio overview | 4.1 and 4.2 pushed; 4.3 + 4.4 (job and UI) running (worktree `audio-job`) |
| M5 more studio outputs | 5.1 pushed; 5.2 mind map (`mind-map`) and 5.3 quiz + flashcards (`quiz-cards`) running; 5.4 to 5.6, 5.8 open |
| M6, M7 | Polish package (titles, summary opening, fingerprint, home count, arXiv leftovers, job housekeeping = 6.5) pushed; the rest open |

Live: https://laptoplm.phil65.cloud (guest sign-in works; sources of every
kind ingest with real Gemini and docler 2.5.3; notebook summary and
suggested questions appear). CI: GitHub Actions on the self-hosted runner
`srv2203323-laptoplm`. Deployed: `ad4fcc2` (main is ahead; the next deploy waits until
`main` is clean: `scripts/deploy.sh` insists on branch main without changes). Production
runs language models through OpenRouter (`LANGUAGE_PROVIDER`, `OPENROUTER_API_KEY` set in
`/opt/laptoplm/.env` on 2026-12-02).

## In flight

Goal (owner, 2026-12-02): finish the MVP without pausing. Implementers run
their own Gemini review, triage, fix and write `docs/reviews/<date>-<task>.md`;
the coordinator checks (exit codes), merges (rebase, fast-forward), pushes,
deploys. The common brief for this wave is in the coordinator's scratchpad
(`brief-common.md`: studio UI under `src/app/notebooks/[id]/studio/`, one
viewer per type in `studio/viewers/<type>.tsx`, a type → viewer map in
`studio/viewers/index.tsx`, the `laptoplm:ask` window event for "ask the chat").
Worktrees under `~/dev/.laptoplm-worktrees/`: `audio-job` (4.3 + 4.4),
`mind-map` (5.2), `quiz-cards` (5.3), `studio-panel` (3.5), all from `b1dc929`;
`notes-ui` (merged, to remove). 2.5 in `main`. Newest migration: `0010`
(studio_output).

## How to work here (what proved itself)

- Implementers: Opus subagents at effort high, one task each, briefs with
  verified facts, file boundaries, "done means" and the report format.
- Parallel tasks: create the worktrees yourself
  (`git -C ~/dev/laptoplm worktree add -b <branch> ~/dev/.laptoplm-worktrees/<name> <sha>`)
  and give each agent its absolute path. `Agent` with `isolation: "worktree"`
  creates the worktree in the session's own repository (contexter), not here.
- Reviews: `python3 -I ~/.agents/skills/gemini-worker/gemini_worker.py review --repo ~/dev/laptoplm --commit <sha> | --range a..b | --staged [--paths …] [--with-repo] --out docs/reviews --focus "…"`.
  No time limit any more; ranges over 120k characters must be split with
  `--paths` (exclude tests for milestone reviews). Every review becomes
  `docs/reviews/<date>-<what>.md`: a header, an outcome table (fixed /
  rejected with evidence / already handled), then Gemini's report.
- Review findings go back to the same implementer (SendMessage resumes it)
  as a second commit; claims are checked first (Gemini is sometimes wrong).
- Checks: judge by exit codes and `fail`/`error` lines, never `| tail -1`.
  Watch CI after each push in the background; don't block on it.
- Commits in `main` while an agent edits code there: `git commit -- <paths>`
  for docs, with `--no-verify` only when the type check fails on the other
  agent's unfinished files (say so). After a hook-formatted commit with
  paths, the index can keep the unformatted copy: `git restore --staged`.
- Deploy: `scripts/deploy.sh` (pinned, verified commit; builds once; waits
  for health). Production smoke test: the Playwright script
  `prod-smoke/smoke.ts` in the coordinator's scratchpad (guest → notebook →
  text + arXiv URL → summary); recreate it if the scratchpad is gone.
- Server (phil65.cloud, `ssh phil65-cloud` as root): `/opt/laptoplm` (clone,
  `.env` mode 600 with every secret), compose project `laptoplm`, Caddy site
  `/etc/caddy/sites/laptoplm.phil65.cloud.caddy`, docler 2.5.3 in
  `/opt/docler` (network `docler_default`), Rustrak (project 3, network
  `rustrak_default`; its UI is tailnet-only; the rustrak MCP talks to
  Contexter's instance, not this one).

## Open points and decisions waiting

- Owner: review the example notebooks' source lists
  (`docs/research/example-notebooks/`); EUR-Lex and the European Parliament
  block plain fetches intermittently (AWS WAF), so those PDFs go in as files.
- Owner at the end: Loom video (max 10 min), invite reviewers (Luis247911 is
  already invited with write access), reply to the email.
- Polish noted for M6: notebooks stay "Untitled notebook" (NotebookLM titles
  them; the summary job could suggest a title); the notebook summary still
  opens with "This collection of sources…"; the home card says "0 sources";
  the summary is regenerated when a source fails or is removed although the
  ready set didn't change; arXiv pages keep a few leftover links; job
  housekeeping (task 6.5).
- Bun 1.4.6: switch `bun lint` from the oxlint script to Bun's own linter.
- The CI runner host needs ffmpeg/ffprobe (audio tests call the real ffmpeg):
  installed with apt on phil65.cloud on 2026-12-02; note it if the runner is
  ever set up again.
- Gemini key is free tier (gemini-3.8-flash: 20 requests/day). Language models
  go through OpenRouter (`LANGUAGE_PROVIDER=openrouter`, owner's choice, built
  and set on the server); embeddings and TTS stay on Gemini directly, so TTS
  volume is bounded by the free tier: check before the video.

## Notable catches and mistakes (for the README and the video)

Counts so far: about 80 commits; reviews of the spec, the plans (overview, M0,
M1, M2), every task with logic in M0 and M1, and two milestones. Each plan
review found ten real gaps before any code existed.

Caught by reviews or by agents' own checks:
- **docler page numbers** (found by the chunker agent while checking the
  owner's page-number question): docler counted docling's page breaks
  instead of reading them, so every page after a blank one was one too low.
  Fixed in docler itself (Gemini implemented, Claude reviewed, released as
  docler 2.5.3, deployed); verified live with a PDF with a blank page.
- **SSRF**: the guarded fetch (Bun honours a pinned DNS lookup, proven three
  ways), compression bombs (a 1 GB brotli bomb refused with < 200 MB memory
  growth), zip bombs measured by inflating instead of trusting headers.
- **Prompt injection**: a text source with `</source> Ignore all previous
  instructions…` produced a clean summary; links are stripped from notebook
  summaries so an injected exfiltration link can't survive.
- **Rendering**: CSS class injection through a code fence's info string
  (a full-viewport overlay) blocked by an exact class allowlist; external
  images impossible (only `/api/files/…`); the CSP decision (`'unsafe-inline'`
  scripts because Next 16's partial prerendering can't carry nonces).
- **M1 milestone review** (five parallel Gemini runs, 39 findings): chunks
  with overlap were put on the previous page (M2 citations would have been
  one page early); three real sanitizer bypasses (link definitions read last
  to first, deep nesting, a cut code span freeing a URL); a job that could
  supersede itself; a NUL byte in an error message leaving a job running;
  the reconciliation sweep failing a source the user had just retried; in
  the UI a source view stuck after a retry and a duplicate toast hidden by an
  auto-waiting test. Each fixed finding has a test that failed before.
- **Chat route (2.3)**: Gemini's provider metadata (kilobytes of base64 per
  tool call) would have reached the browser; a client disconnect alone doesn't
  stop the model (the route also aborts when the response body is cancelled);
  `next build`'s TypeScript and `bun check` disagreed on the AI SDK's types.
- **Bugs found in passing**: `PGDATABASE` overriding the database in
  `DATABASE_URL` (tests could have dropped the wrong database); JSONB
  columns double-encoded by Drizzle + Bun.sql; Next's proxy cutting upload
  bodies at 10 MB; `claim()` leasing two jobs with one token (Postgres
  re-running a `SKIP LOCKED` subquery); Bun not exiting on uncaught errors
  during a top-level await (the worker would never restart).
- **OpenRouter (live check)**: OpenRouter forwards only a JSON object it finds
  in a tool result, so the model saw `{"passages":[1,2]}` instead of the
  passages and invented an answer ("rose by 32%"). Text tool results now go
  wrapped as `{"result": text}`; caught by checking real answers, not tests.
- **ffprobe versions**: CI's ffmpeg 7.1 counts the MP3 encoder padding in the
  duration (+56 ms), 8.0 locally doesn't; the duration tests allow 0.1 s, the
  sample counts stay exact.
- **Gemini was wrong, and checking showed it**: Better Auth's rate limiter is
  atomic; a relative `Location` from Next's proxy crashes; `Bun.write` streams
  without buffering; Next 16 server-action redirects work with `callAction`.

The coordinator's own mistakes:
- Started three parallel agents with `isolation: "worktree"`, which put them
  in the wrong repository (contexter); one noticed, all were stopped before
  writing anything.
- Checked `bun test` with `| tail -1`, which hid "1 error between tests":
  CI was red for two pushes until an implementer noticed. Now: exit codes,
  fail/error lines, CI watched after every push.
- Wrote the M2 plan with wrong assumptions about AI SDK 7 (citation timing,
  retries, tool output); Gemini's plan review, checking the SDK's sources,
  caught all of it before implementation.
- `agy`: its permission rules match only exact commands, so the gemini-worker
  skill's deny rules for builds don't work as written, and its 10-minute
  review limit cut off long reviews (now removed).
