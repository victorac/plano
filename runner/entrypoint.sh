#!/bin/sh
# Environment:
#   PLANO_REPO     Git URL of the project (required)
#   PLANO_LAKE     lake URL, e.g. s3://bucket/project/ (required; the runner never uses .lake)
#   PLANO_COMMIT   commit or branch to run (default: the default branch)
#   PLANO_PATH     project folder inside the repo (default: the repo root)
#   PLANO_NODES    space-separated node ids to run (default: all stale nodes)
#   PLANO_FORCE    1 to rerun up-to-date nodes
#   GITHUB_TOKEN   for private GitHub repositories
set -eu
: "${PLANO_REPO:?set PLANO_REPO}"
: "${PLANO_LAKE:?set PLANO_LAKE}"
if [ -n "${GITHUB_TOKEN:-}" ]; then
  git config --global url."https://x-access-token:${GITHUB_TOKEN}@github.com/".insteadOf "https://github.com/"
fi
git clone --quiet "$PLANO_REPO" project
cd project
if [ -n "${PLANO_COMMIT:-}" ]; then git checkout --quiet "$PLANO_COMMIT"; fi
echo "plano runner: $(git rev-parse --short HEAD) -> $PLANO_LAKE"
cd "${PLANO_PATH:-.}"
set -- run --lake "$PLANO_LAKE"
if [ "${PLANO_FORCE:-}" = "1" ]; then set -- "$@" --force; fi
# shellcheck disable=SC2086
exec plano "$@" ${PLANO_NODES:-}
