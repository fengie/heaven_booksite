#!/usr/bin/env bash
set -euo pipefail

revision=$(git rev-parse HEAD)
test "$revision" = "$GITHUB_SHA"
image="heaven-booksite:sha-$revision"
archive="$RUNNER_TEMP/booksite-image.tar.gz"
docker build --build-arg "BOOKSITE_SOURCE_SHA=$revision" -t "$image" .
docker image save "$image" | gzip -n > "$archive"
docker image rm "$image"
docker image load --input "$archive"
node scripts/smoke-https.mjs "$revision" --image
bash scripts/smoke-image.sh "$image" "$revision"
