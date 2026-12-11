#!/usr/bin/env bash
set -euo pipefail

case "$#:${1-}" in
  0:) retain_archive=false ;;
  1:--retain-archive) retain_archive=true ;;
  *) printf 'Usage: %s [--retain-archive]\n' "$0" >&2; exit 2 ;;
esac

revision=$(git rev-parse HEAD)
test "$revision" = "$GITHUB_SHA"
image="heaven-booksite:sha-$revision"
if "$retain_archive"; then
  archive="$RUNNER_TEMP/booksite-image.tar.gz"
else
  archive=$(mktemp "$RUNNER_TEMP/booksite-image.XXXXXXXX.tar.gz")
  trap 'rm -f -- "$archive"' EXIT
fi
docker build --build-arg "BOOKSITE_SOURCE_SHA=$revision" -t "$image" .
docker image save "$image" | gzip -n > "$archive"
docker image rm "$image"
docker image load --input "$archive"
node scripts/smoke-https.mjs "$revision" --image
bash scripts/smoke-image.sh "$image" "$revision"
