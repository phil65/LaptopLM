# M7 security review: LIMITS AND OPS (cost, denial of service, operations)

Reviewer: Claude Opus 5.5 (subagent). Code: worktree `security` at `01b986b`; the same commit is live
(`/api/health` says `01b986b`). Production read with read-only commands only: Caddy config,
`df`, `docker ps/stats/network inspect`, firewall rules, runner users and logs, the *names* of
the variables in `/opt/laptoplm/.env`. No value of any secret was printed. Proofs are
scratch tests run against the local dev Postgres (`bun test` makes and drops its own database):
`security/limits/*.test.ts` next to this file.

## Summary

The money side holds: every model call is metered, the global $5/day cap stops real spending,
and reservations, the advisory lock, expiry and settlements work as designed. Availability is
the weak side. The budget is tight enough that a single person can **use up the day's budget for
everyone**, either by deleting a source while it is ingested (its job's later calls then count to
nobody and skip the per-user share: LIMITS-1, proven) or just with the five guests one IP may
create in an hour (5 × $1 = the whole $5: LIMITS-2, proven). Separately, one guest can **stall the
single FIFO worker** for everyone with work that costs nothing against the budget (LIMITS-3). On
the ops side, the **CI runner is root on the server** (docker group), and any collaborator with
write access, including the invited reviewer, can run a workflow there (LIMITS-4). Disk growth has
no cap (LIMITS-5).

Counts: critical 0, high 4, medium 1, low 4, info 2.

## Findings

### LIMITS-1 (high): removing a source while it is ingested makes the rest of the job's model calls nobody's, so they skip the user's daily share

- Where: `src/lib/jobs/worker.ts:291` (the job's usage scope looks the owner up for each call),
  `src/lib/usage/owner.ts:19-53` (`jobNotebook` returns null once the source or notebook is gone),
  `src/lib/usage/scope.ts:76-88` (null owner: `userId: null`), `src/lib/usage/budget.ts:120`
  (`if (!tier.known || tier.exempt) return undefined`: no share check for nobody's calls),
  `src/lib/ingest/job.ts:273-347` (nothing checks whether the source still exists between the
  extraction and the embeddings and summary; each embedding batch of 100 chunks reserves
  separately and looks the owner up again).
- Scenario: a guest adds a URL whose server sends 10 MB of text slowly (anything below the
  guarded fetch's 15 s), or a large text PDF (docler takes its time). While the panel shows
  "processing", they remove the source (`removeSourceAction`, or the notebook). The job carries on
  with what it extracted: about 2.5M tokens of embeddings (about $0.50) plus the summary. Every
  reservation now finds no owner, counts to nobody, and only the global budget is checked. They
  add the next URL (10 a minute allowed). After about ten rounds (a few minutes, paced by the
  worker) the day's $5 is gone and every user, the hiring panel too, reads "The demo's daily
  budget is used up" until 00:00 UTC. The guest's own share stays at $0, so nothing ever stops
  them.
- Evidence: `security/limits/orphan-spend.test.ts` runs the real ingest job through `runJob`
  with the metered mock models and a guest share of $0.0001. Control: the same ingestion without
  the removal fails with "You've used your share of today's AI budget". With the removal during
  extraction, the job is `done`, 6 usage rows with `user_id NULL` cost $0.096 (1.27M characters),
  and `spentToday(guest)` is 0. This is the "nobody's calls" hole that review 6.1 #3(b) fixed for a
  guest signing in, reached another way: the per-call lookup added then returns null once the
  subject is deleted.
- Studio jobs are mostly covered: `progress()` aborts the job once its output is gone
  (`src/lib/studio-outputs/job.ts:123-128`), which leaves only millisecond windows.
- Fix (small): in `runJob`, look up the owner once when the job starts (`jobTrace` already does,
  when tracing is on) and use it when the per-call lookup returns null:
  `owner: async () => (await jobOwner(job.payload)) ?? startOwner`. That keeps 6.1 #3(b) (a moved
  notebook resolves to its new owner) and puts the calls of a deleted subject on the user who
  started them. Also worth having: the ingest job checks that its source still exists before the
  embeddings (as studio's `progress()` does), so no money is spent on something deleted.

### LIMITS-2 (high): the day's budget is exactly one IP-hour of guests

- Where: `src/lib/env.ts:149-154` (`DAILY_BUDGET_USD` 5, `GUEST_DAILY_SPEND_USD` 1),
  `src/lib/auth/server.ts:51,64` (5 guest sign-ins per IP and hour, IPv6 per /64),
  `src/lib/usage/budget.ts:110-126` (only a global total and a per-user share: no cap for all
  guests together, nothing kept back for signed-in users). Production sets none of these (only
  the variable names in `/opt/laptoplm/.env` were read): the defaults apply.
- Scenario: from one IPv4 address, create five guests (the limit). Each copies the EU AI Act
  example (instant, no ingestion cost) and asks for a few studio reports or outputs over the whole
  sources (context up to 500k tokens, about $0.40 each; studio route 10 a minute). Within a few
  minutes the five $1 shares add up to the $5 global budget and everyone is refused until 00:00
  UTC. With IPv6 it is even easier: the site has an AAAA record (`2a02:4780:7e:80c3::1`), the limit
  is per /64, and a free tunnel-broker /48 holds 65,536 of them. Tor or a few proxies do the same
  over IPv4. The real cost stays capped at $5: this is denial of service, not a bill.
- Evidence: `security/limits/budget-dos.test.ts` reads the production defaults
  (`{daily: 5, guestDaily: 1, userDaily: 3}`, 5 sign-ins per IP and hour), lets five guests spend
  their shares, and a GitHub user's next chat step ($0.01) is refused with "The demo's daily
  budget is used up". Caddy cannot be bypassed for the IP (see Checked and fine), so the per-IP
  limit works as built. It is too generous for this budget.
- Fix (small): add a daily cap for all guests together (for example half the day's budget), so
  guests can never take the part kept for signed-in users. A boolean `guest` on the `usage` row,
  set at reservation (the tier is known there), plus `sum(...) FILTER (WHERE guest)` in
  `refusal()`. One additive migration. Until then, as settings: a lower
  `GUEST_DAILY_SPEND_USD` (around 0.3), a higher `DAILY_BUDGET_USD` for the review weeks, and
  `GUEST_SIGNINS_PER_HOUR=3`.

### LIMITS-3 (high): one guest can stall the single worker for everyone, at no cost to their share

- Where: `src/lib/jobs/queue.ts:105` (claims strictly FIFO by `run_after, created_at`, no
  per-user fairness), one worker process that runs one job at a time (`src/worker/index.ts`,
  `compose.yml`), `src/lib/ingest/extract/index.ts:185-186` (a conversion that fails or times out
  settles at $0), `src/lib/ingest/extract/docler.ts:18` (5 minute timeout, non-retryable),
  `src/lib/env.ts:142` (`MAX_ACTIVE_STUDIO_OUTPUTS` 20 for guests too), notes (100 per notebook,
  each save an ingest job; their rate limit was deliberately left out in review 6.1 #9).
- Scenario A (no special input): a guest queues 30 sources (3 notebooks × 10), 20 studio outputs
  (presentations: deck generation up to 3 min ×2 attempts plus a Chromium render; a few cents
  each, so the $1 share allows all 20) and a few hundred note indexings. Five guests from one IP
  make that 100 studio jobs. A reviewer who adds a source next waits behind all of it: tens of
  minutes to hours of "processing".
- Scenario B (free and long): 20 MB scanned PDFs (thousands of small page images: docling OCRs
  each page on the CPU). Each holds the worker for the full 5 minutes, then fails as "took too
  long" and is settled at $0, so the share never fills. Remove and re-add (10 uploads a minute):
  the queue never drains. docler runs the conversion in a thread (`docler/converters/base.py:274`,
  `anyenv.run_in_thread`), and a thread can't be cancelled: after LaptopLM's timeout docler keeps
  converting while the next request starts another one. docler has no page cap and no concurrency
  limit, no CPU limit, 8 GB of memory (5.6 GB in use while idle), on a 4-core host whose swap is
  already 3.2 of 4 GB used. The whole host slows down, Postgres and the app with it.
- Evidence: the code paths and production's configuration as read. Scenario B's conversion time
  wasn't measured: load against docler, local or live, was out of bounds.
- Fix (small, in this order): settle a timed-out conversion at its estimate instead of $0, so
  slow documents count against the share; lower caps for guests on pending work: active studio
  outputs (for example 3) and pending sources; a docling page cap for guests (about 300 pages) and
  `max_num_pages` or a timeout inside docler. Later: a second worker process for ingestion, so
  studio jobs can't block new sources; or fair claiming (the oldest job of the user with the
  fewest running).

### LIMITS-4 (high): the CI runner is root on phil65.cloud, and every collaborator can run workflows on it

- Where: `.github/workflows/ci.yml` (`runs-on: [self-hosted, laptoplm]`, triggered by `push`,
  `pull_request` from branches of the repository and `workflow_dispatch`); on the server
  `ghrunner-laptoplm` is in group `docker` (`id`: `groups=…,989(docker)`, socket `root:docker
  660`).
- Scenario: the repository is a personal one (`phil65/LaptopLM`, owner type User), so
  collaborators always get write access; Luis247911's invitation is pending with `write`, and
  `main` isn't protected. A collaborator, or anyone holding their GitHub session or token, pushes
  a branch whose `ci.yml` runs
  `docker run -v /:/host … cat /host/opt/laptoplm/.env` (or opens a PR: `pull_request` runs the
  PR's version of the workflow). That is root on the server: every LaptopLM secret (Gemini and
  OpenRouter keys, `BETTER_AUTH_SECRET`, the GitHub OAuth secret, the docler token, the database),
  plus docler, Rustrak and Contexter's runner (`ghrunner`, also in `docker`) on the same host. The
  spec keeps the repository private so that forks can't run code; it doesn't cover collaborators,
  who can change the workflow file, and an `if:` guard in the workflow can't help, because the
  attacker edits it.
- Evidence: `id ghrunner-laptoplm`, `stat /var/run/docker.sock`,
  `gh api repos/phil65/LaptopLM` (private, personal), `…/invitations` (Luis247911: write),
  `…/branches/main/protection` (404, not protected). Nothing was run on the runner.
- Fix: before anyone else gets write access, either move the workflows to GitHub's runners
  (Actions minutes are back since 2026-12-01) or don't give reviewers repository access (a
  read-only export or a mirror without self-hosted workflows). If the self-hosted runner has to
  stay: rootless Docker (or Podman) for `ghrunner-laptoplm` instead of the `docker` group.

### LIMITS-5 (medium): nothing caps disk use, and failed or abandoned data stays forever

- Where: `src/lib/usage/limits.ts:47-74` (counts only: guests 3 notebooks × 10 sources × 20 MB =
  600 MB; signed-in users 50 × 50 × 50 MB = 125 GB), `src/lib/ingest/extract/index.ts:186` (a
  failed conversion costs $0, and the failed source keeps its file), no clean-up of guests (a
  guest whose 7-day session ended can never reach their data again, and it is never deleted),
  `src/lib/notebooks/copy.ts` (a copy duplicates sources' Markdown and every chunk with its
  embedding, with no rate limit and no model cost).
- Scenario: the `files` and `postgres` volumes live on the root disk (197 GB, 108 GB free) that
  Postgres, docler, Rustrak, Caddy, the CI runners and Docker share. Uploads that sniff as PDF but
  don't convert cost nothing and stay stored: 600 MB per guest, 5 guests an hour per IP is about
  70 GB a day from one IP. One GitHub account alone may store 125 GB. Copying the examples over
  and over (copy, delete, copy) adds database growth and WAL churn for free. A full disk stops
  everything on the host, not only LaptopLM.
- Evidence: the code and `df -h` on the server. Not run (that would mean filling a disk).
- Fix (small): a per-user stored-bytes cap (sum of `source.size`, checked under the notebook lock
  the upload already takes), much lower for guests (for example 100 MB); count failed conversions
  at a minimum; a rate limit on copies (the `sources` route's); a sweep that deletes guests idle
  for N days (their rows cascade, their files go through `removeUnreferencedFiles`); a disk alert
  (Healthchecks or a cron with `df`).

### LIMITS-6 (low): CI's Postgres service listens on all interfaces, past the firewall, with password `ci`

- Where: `.github/workflows/ci.yml:51-53,96-97` (`ports: - 5432`).
- Scenario: the runner creates the service with `-p 5432` (runner log
  `_diag/Worker_20261202-071910-utc.log`), so Docker publishes `0.0.0.0:<ephemeral>`. Docker's
  rules run before UFW's (`FORWARD`: `DOCKER-USER` (empty), `DOCKER-FORWARD`, then `ufw-*`), so
  the port is open to the internet while a test or E2E job runs. Its superuser password is `ci`.
  Someone scanning at that moment gets a Postgres superuser and, with `COPY … FROM PROGRAM`, a
  shell in that throwaway container. Impact is limited: test data, CPU for a few minutes, and
  from there only ports UFW allows (80/443).
- Evidence: the runner log and `iptables -S FORWARD` / `DOCKER-USER` (read only). Not probed
  (no CI run was started).
- Fix: `ports: ["127.0.0.1::5432"]` (a random port on loopback only; check in one run that
  `job.services.postgres.ports['5432']` still resolves), or for the whole host:
  `iptables -I DOCKER-USER -i eth0 -m conntrack --ctstate NEW -j DROP`, kept across reboots.

### LIMITS-7 (low): Next.js buffers up to 10 MB of every POST the proxy runs on, and nothing upstream limits bodies

- Where: `src/proxy.ts` (the matcher covers every route except the upload),
  `node_modules/next/dist/server/body-streams.js` (`cloneBodyStream` reads the body as it arrives
  and keeps up to `proxyClientMaxBodySize`, 10 MB by default), `next.config.ts` (not lowered),
  `Caddyfile.laptoplm` (no `request_body max_size`), app `mem_limit: 1g`.
- Scenario: a hundred slow POSTs of 10 MB each, also signed out (a POST to a page passes the proxy
  as a possible Server Action; `/api/*` without a cookie is answered with 401 only after the clone
  started), add up to the app's 1 GB: it gets OOM-killed and restarts. The attacker has to send the
  bytes (about 1 GB), so it's a bandwidth-bound DoS. The routes' own caps (chat 64 KB, studio
  16 KB, Server Actions 1 MB) apply only after the copy.
- Evidence: Next's docs (`proxyClientMaxBodySize.md`) and the code paths in `next-server.js`
  (lines 1198, 1227, 1313). Not run.
- Fix: `experimental.proxyClientMaxBodySize: "1mb"` (the upload route isn't proxied, so nothing
  larger goes through it), and `request_body { max_size 60MB }` in the Caddy site.

### LIMITS-8 (low): a hung worker is reported unhealthy but never restarted

- Where: `compose.yml` (worker healthcheck plus `restart: unless-stopped`).
- Scenario: Docker restarts a container when it exits, never because it is unhealthy. If the
  event loop blocks (the code itself calls pdf.js's work on a crafted PDF unstoppable and bounds
  it only with a page cap) or the loop wedges otherwise, the healthcheck goes red and stays red;
  every job waits until someone notices. Rustrak gets no event for a hang.
- Fix: make the healthcheck end the process when the heartbeat is stale (for example
  `… || kill -9 $(pgrep -f worker/index.ts)`): the container then exits and the restart policy
  takes over. Or a Healthchecks.io check pinged from the worker's heartbeat.

### LIMITS-9 (low): every secret goes to every container, also to the worker that runs Chromium without a sandbox

- Where: `compose.yml` (`env_file: .env` for app, worker and migrate), `Dockerfile`
  (`CHROME_NO_SANDBOX=1`).
- Scenario: the worker renders model-made slides in Chromium without its sandbox. A renderer
  exploit there (the rendering area judges how likely that is) runs as `app` in a process that has
  `BETTER_AUTH_SECRET` (forge any user's session cookie), the GitHub OAuth secret and the database
  URL in its environment, none of which the worker needs.
- Fix: two env files: the app gets auth, database, AI keys and Sentry; the worker gets
  database, AI keys, docler and Sentry (no `BETTER_AUTH_SECRET`, no GitHub secret); migrate gets
  the database only.

### LIMITS-10 (info): CI actions and base images are pinned by tag on a root-equivalent runner

- `actions/checkout@v4`, `oven-sh/setup-bun@v2` (third party), `actions/cache@v4`,
  `actions/upload-artifact@v4`; `oven/bun:1.4.5`, `pgvector/pgvector:pg18`. A moved tag runs on
  the host as in LIMITS-4. Pin the actions by commit SHA (and the images by digest) for as long
  as the runner is self-hosted.

### LIMITS-11 (info): small limits with side effects

- The panel in one office behind one NAT shares one guest bucket: the 6th guest sign-in in an
  hour gets a 429 (GitHub sign-in still works). Say so on the sign-in page, or raise the limit
  during the review window (but see LIMITS-2).
- Retrying a failed audio, video or infographic output skips its daily count
  (`src/lib/studio-outputs/queries.ts:330-333`, by decision). The share bounds it; with
  LIMITS-1 fixed that holds.

## Checked and fine

- Caddy 2.11.2 (the live version, tested locally with the same binary): a client's
  `X-Forwarded-For` (one value, a list, or several headers) is replaced by the connecting address.
  The server's global options have no `trusted_proxies`, so the per-IP guest bucket can't be
  spoofed through Caddy.
- The app listens on `127.0.0.1:3100` only. Postgres, docler and Rustrak aren't published beyond
  loopback. Only `rustrak` shares a network with the app (`rustrak_default`); `docler_default`
  holds only the worker and docler.
- Better Auth's guest limit: path variants (trailing slash, `//`, `%61`, case, `./`, query) give
  404 or count in the same bucket (`guest-paths.test.ts`). Forwarded chains fall into one shared
  bucket. The database counter is atomic and survives restarts.
- Budget: one advisory lock for reservations; the user row held `FOR KEY SHARE`; estimates err
  high (3 characters per token, 16k output tokens by default, unknown models at the highest
  price); a provider's 4xx settles at $0; a cancelled stream settles at its estimate; expired
  reservations stop counting after 20 min; settling only once.
- Every model call is metered: the helpers wrap each model at `doGenerate`, `doStream`,
  `doEmbed` and speech; `bypass.test.ts` guards imports; docler pages are metered; no direct
  `fetch` to a model provider in `src`.
- The examples' exemption: only the operator's seed can make calls billed to
  `laptoplm-examples`. Chat, retries, studio and sources all require the owner
  (`requireNotebook`, `requireSource`, `requireOutput`), so a visitor gets 404 and can't start a
  job on an example.
- Quotas over time are rows (`quota_event`) under a per-user advisory lock; deleting an output
  doesn't give its daily count back; a guest signing in takes their usage and quota rows along.
- Body caps: chat 64 KB, studio and report 16 KB, read while streaming; uploads streamed to disk,
  capped by `Content-Length` and while streaming, 30 s idle and 10 min deadline, not buffered,
  and kept out of the proxy.
- Chat: 4 steps, 2,048 output tokens, 90 s timeout, history limited, one answer per notebook (a
  lock row with TTL and a token); reports: 4,096 tokens, 120 s.
- Job queue: leases with heartbeat, a reaper, a timeout per type, at most 3 attempts with a backoff
  capped at 10 min; invalid payloads fail without a retry; more than 2 abandoned handlers make the
  worker exit; done jobs pruned after 7 days.
- Image and containers: non-root `app` user (UID 10001); app files root-owned and read-only;
  `bun install --ignore-scripts`, production dependencies only; no secrets in the image
  (`.dockerignore` drops `.env*`, the build needs none); tini as PID 1; memory limits on every
  service; Docker logs rotated (10 MB × 3). `/opt/laptoplm/.env` is `root:root 600`.
- Deploy: `scripts/deploy.sh` ships only a pushed, verified commit and checks it through Caddy.
- Sentry/Rustrak: server only, no browser SDK (no DSN in pages); `sendDefaultPii: false`;
  cookies, bodies, query strings and client IPs scrubbed; prompts and outputs off by default; an
  incoming `sentry-trace` header can't switch sampling on; no trace headers sent to providers,
  docler or fetched URLs.
- Dependencies: exact versions for the risky ones and a frozen `bun.lock`. `@markmap/*` 1.1.1
  comes from the official markmap repository, has no install scripts and runs only in the browser.
  Locally only `sharp` and `unrs-resolver` may run install scripts; the image runs none.
- Worker memory: one job at a time, one Chromium at a time, ffmpeg and marp under timeouts; an
  upload is held at most three times in memory (≤ 150 MB for 50 MB), within 2 GB.

## Files

- Proofs (run from the worktree: `bun test <file>`):
  `security/limits/orphan-spend.test.ts` (LIMITS-1), `security/limits/budget-dos.test.ts`
  (LIMITS-2), `security/limits/guest-paths.test.ts` (the guest limit holds).
  `security/limits/xff/` is the Caddy test (Caddyfile and echo server; Caddy 2.11.2 in
  `security/limits/caddy-dl/`).
