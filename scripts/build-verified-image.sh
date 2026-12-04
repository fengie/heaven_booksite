#!/usr/bin/env bash
set -euo pipefail

revision=$(git rev-parse HEAD)
test "$revision" = "$GITHUB_SHA"
docker build --build-arg "BOOKSITE_SOURCE_SHA=$revision" -t booksite-test .
bash scripts/smoke-image.sh booksite-test "$revision"
