#!/usr/bin/env bash
# Deploys origin/main to phil65.cloud: /opt/laptoplm, compose project `laptoplm`.
# Run locally, from a checkout whose `main` is pushed: `scripts/deploy.sh`.
# The Caddy site (Caddyfile.laptoplm) is installed by hand, not here.
set -euo pipefail

HOST=phil65-cloud
DIR=/opt/laptoplm
HEALTH_URL=https://laptoplm.phil65.cloud/api/health

fail() {
  echo "deploy: $*" >&2
  exit 1
}

cd "$(git rev-parse --show-toplevel)"

# What goes live is origin/main; refuse when this checkout says something else, so
# nobody deploys believing their local work is in it.
branch=$(git symbolic-ref -q --short HEAD) || fail "detached HEAD; check out main first"
[[ "$branch" == main ]] || fail "on branch $branch; check out main first"
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  fail "uncommitted changes to tracked files (git status); commit or discard them first"
fi
git fetch -q origin
local_main=$(git rev-parse main)
remote_main=$(git rev-parse origin/main)
if [[ "$local_main" != "$remote_main" ]]; then
  fail "local main (${local_main:0:7}) isn't origin/main (${remote_main:0:7}): push or pull first"
fi
echo "deploy: origin/main is ${remote_main:0:7}"

# From here on, a failure shows the services' last log lines.
# shellcheck disable=SC2329 # called by the trap
on_exit() {
  local status=$?
  if ((status != 0)); then
    echo "deploy: failed (exit $status); the services' last log lines:" >&2
    # shellcheck disable=SC2029 # $DIR expands here, on purpose
    ssh "$HOST" "cd $DIR && docker compose logs --no-color --tail 30 \
      laptoplm-migrate laptoplm-app laptoplm-worker" >&2 || true
  fi
}
trap on_exit EXIT

# The server deploys exactly the commit checked here, not whatever origin/main is by
# then: a push in between can't go live unverified.
# The image is built once, by the one service that has `build:`; migrate and worker run
# the same tag. `--wait` returns once every service is running and healthy (app: its
# /api/health, worker: its heartbeat); the one-shot laptoplm-migrate must have exited 0
# first (app and worker depend on it with service_completed_successfully), and a failed
# migration fails `up`.
ssh "$HOST" DIR="$DIR" COMMIT="$remote_main" bash -s <<'REMOTE'
set -euo pipefail
cd "$DIR"
git fetch -q origin
if ! git merge-base --is-ancestor "$COMMIT" origin/main 2>/dev/null; then
  echo "deploy: commit $COMMIT isn't on the server's origin/main after fetching" >&2
  exit 1
fi
# The server's clone only mirrors origin/main: nothing is changed there by hand (the
# untracked, git-ignored .env survives a hard reset), so the reset loses nothing.
git reset -q --hard "$COMMIT"
APP_COMMIT=$(git rev-parse --short HEAD)
export APP_COMMIT
echo "deploy: building and starting $APP_COMMIT on $(hostname)"
# The build inlines APP_COMMIT and .env's SENTRY_DSN for the browser (compose.yml's build
# args; never echoed here).
docker compose build laptoplm-app
docker compose up -d --wait --wait-timeout 300
REMOTE

# From here, through Caddy and TLS: the deployed commit must be the one answering.
attempts=10
for ((attempt = 1; attempt <= attempts; attempt++)); do
  live=""
  if response=$(curl -s --max-time 10 -w '\n%{http_code}' "$HEALTH_URL"); then
    code=${response##*$'\n'}
    if [[ "$code" == 200 ]]; then
      live=$(sed -n 's/.*"commit":"\([0-9a-f]*\)".*/\1/p' <<<"${response%$'\n'*}")
      if [[ -n "$live" && "$remote_main" == "$live"* ]]; then
        echo "deploy: live, commit $live"
        exit 0
      fi
      problem="answers with commit '${live:-none}'"
    else
      problem="answers with HTTP $code"
    fi
  else
    problem="unreachable (curl exit $?)"
  fi
  echo "deploy: $HEALTH_URL $problem, expected ${remote_main:0:7} ($attempt/$attempts)"
  if ((attempt < attempts)); then sleep 3; fi
done
fail "$HEALTH_URL $problem after $attempts attempts, expected ${remote_main:0:7}"
