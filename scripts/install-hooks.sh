#!/bin/sh
# Points git at the repository's hooks. Outside a git checkout (Docker builds,
# tarballs) there is nothing to set up.
if git rev-parse --git-dir >/dev/null 2>&1; then
  git config core.hooksPath .githooks
fi
exit 0
