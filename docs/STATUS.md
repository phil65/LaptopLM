# LaptopLM: status and handoff

The working state for whoever picks this up next (a new coordinator session,
or the same one after its context was compressed). Read this first, then
`AGENTS.md`, the spec (`docs/specs/2026-12-01-laptoplm-design.md`, its
Decisions table and "How it's built") and the plans in `docs/plans/`.
Keep it current: update it when a milestone or a decision changes.

Last updated: 2026-12-02 14:00 CET, at the feature freeze (`59da863`, live as `e1a81ee` + docs).

## Where things stand

| Milestone | State |
| --- | --- |
| M0 walking skeleton | Done, live, milestone review done |
| M1 sources and ingestion | Done: all tasks, the milestone review (39 findings: server 21 fixed, 2 rejected, 6 already handled; UI 7 fixed, 3 partly, 2 rejected) and its fixes; outcomes in `docs/reviews/2026-12-01-m1-milestone-{server,ui}.md` |
| M2 chat with citations | Done: 2.0 to 2.6, milestone review (11 findings, all fixed: `docs/reviews/2026-12-02-m2-milestone.md`), real-model check through OpenRouter (`docs/reviews/2026-12-02-m2-task-2.6-real-models.md`) |
| M3 notes and reports | Done: 3.1 to 3.5 (studio panel: tiles, customize dialogs, output list, reports streaming into notes) |
| M4 audio overview | Done: 4.1 to 4.4, E2E through the panel; live check: 3.8 min Deep Dive in 135 s, about $0.07 |
| M5 more studio outputs | Done: 5.1 to 5.6 (mind map, quiz, flashcards, presentation with Marp + Chromium, video overview, infographic via OpenRouter at ~$0.05/image), 5.8 data table |
| M6 limits, examples, polish | Done: 6.1 + 6.2 budget and quotas (since M7: `DAILY_BUDGET_USD` default 10, all guests together 4, each guest $1/day), daily caps for audio, video, infographic and presentation, 6.3 example notebooks, 6.4 polish, 6.5 job housekeeping |
| M7 security review and hand-off | Done: 7.1 security review (four Opus reviewers, four Gemini audits) and 7.2 its fixes (`docs/reviews/2026-12-02-m7-security-*.md`, reports in `docs/reviews/security/`), a final review of the code since (`docs/reviews/security/final-review.md`: no findings); 7.3 live check with printed page labels and 7.5 exploratory test (both passed; fixes in `docs/reviews/2026-12-02-m7-exploration-fixes.md`); 7.4 README; 7.6 diagrams and the cost page on GitHub Pages (https://phil65.github.io/LaptopLM/, only `docs/diagrams/` is published) |
| M8 more source types (owner, 2026-12-02) | Done: 8.1 discover sources (web search via OpenRouter, ~$0.004 a search), 8.2 YouTube (captions, else Gemini reads the video in 10-minute pieces; recitation refusals come in as notes), 8.3 audio files (transcribed, cited by time); plus a last batch: usage indicator, audio speed and transcript seeking, Configure chat, copy, notes export, notebook search |
| Freeze | Feature freeze at `e1a81ee`: GitHub issues #1 to #5 fixed and closed. Left for the owner: `/security-review` in a LaptopLM session (commands in the coordinator's last message), the Loom video, the reply. A2UI and share links were considered and skipped |

Live: https://laptoplm.phil65.cloud (guest sign-in works; sources of every
kind ingest with real Gemini and docler 2.5.3; notebook summary and
suggested questions appear). CI: GitHub Actions on the self-hosted runner
`srv2203323-laptoplm`. Deployed: `8f2fb62`; production checked by hand with real
models: chat, mind map, quiz, presentation, video and audio overviews all ready.
`scripts/deploy.sh` insists on branch main without changes. Production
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
Worktrees under `~/dev/.laptoplm-worktrees/` (that wave's `examples`, `data-table`
and `quotas-studio` are merged). Main is the integration point; I
tell running agents to rebase after each merge (viewer map, worker registry,
env and mock conflicts: keep both sides). Newest migration: `0013` (job owner and
claim time, guests' usage).
The machine gets loaded by parallel agents (load ~30): E2E then times out at the
default worker count; `bun e2e --workers=2` passes. A timing test
(`meta.test.ts`, 50 ms) can fail under that load; it passes alone.
The production smoke test (`prod-smoke/smoke.ts`; `studio.ts <notebook-url> <tile>…`
generates studio outputs, `ask.ts` asks one question and waits for "Save to note")
signs in as a new guest each run (`rm state.json` first: guests may own 3
notebooks); guest sign-ins are limited to 5 per IP and hour.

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
- From 2.6 (owner may decide): answers can take up to 24 s to the first word,
  mostly the model pausing 4-15 s between steps (searches take 0.3-0.7 s); a
  lower reasoning effort would trade quality for speed. (A PDF's title: decided
  in 6.4, the file name stays unless it's generic or machine-made.)
- For M7's security review: markmap 1.1.1 (`@markmap/*`, exact pins) is a very
  new release line with one maintainer; labels go in as text and render as SVG
  text (checked), but it's a supply-chain point to look at (M7's limits review
  checked it: the official repository, no install scripts, browser only). An audio job's
  retry records every part again (up to twice the TTS cost; 6.1 territory).
- Polish left after 6.4 (expanded viewers are built): the studio list
  polls every ~4 s instead of 2 (SWR dedupe, suspected). The presentation's
  outline isn't editable before rendering (spec says it can be; not built).
  The worker runs one job at a time in its main lane (a second studio output
  waits), plus quick jobs (text, pages, notes, summaries) in a second lane.
- Browser Sentry (since `b60a215`): the browser reports through our own tunnel
  `/api/e` (same-origin, 1 MiB, 10 s, our DSN only; no visitor IP forwarded). The
  DSN key is public by design (it can only send events); Rustrak project 3 has a
  rate limit (owner, 2026-12-02). Contexter uses Sentry's own tunnel handler, which
  forwards the visitor's IP and has no body cap: worth the same change there.
- Bun 1.4.6: switch `bun lint` from the oxlint script to Bun's own linter.
- The CI runner host needs ffmpeg/ffprobe (audio tests call the real ffmpeg):
  installed with apt on phil65.cloud on 2026-12-02; note it if the runner is
  ever set up again.
- The CI runner host needs Chromium for the slides (presentation and video tests
  render with marp-cli; without it they skip): `chromium-headless-shell`, installed
  with apt on phil65.cloud on 2026-12-02 (the image has the same package).
- Gemini key is free tier (gemini-3.8-flash: 20 requests/day). Language models
  go through OpenRouter (`LANGUAGE_PROVIDER=openrouter`, owner's choice, built
  and set on the server), and with them embeddings (`EMBEDDING_PROVIDER`, since
  `5773c3b`) and the infographic's images; only TTS stays on Gemini directly, so
  TTS volume is bounded by the free tier: check before the video.

## Notable catches and mistakes (for the README and the video)

Counts at `431131f` (the README's "How this was built" has them too): 220
commits from 2026-12-01 15:38 to 2026-12-02 10:23; 58 review files in
`docs/reviews/` with about 500 findings (about 390 fixed, about 40 rejected with
evidence); 2,002 `bun test` tests in 117 files, 54 E2E tests. Each plan review
found ten real gaps before any code existed.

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
- **OpenRouter's last step (2.6)**: with tools switched off, Gemini through
  OpenRouter still called the search tool on the last step, failing the
  answer ("busy"); the last step now gets no tools and the results as text.
- **Safety refusals without text (5.2's review)**: the AI SDK throws
  `NoOutputGeneratedError` without a finish reason, so jobs retried a refusal;
  now a content-filter `NoObjectGeneratedError` (fixes the audio script too).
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
