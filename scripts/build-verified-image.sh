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
  suffix=${archive##*/}
  suffix=${suffix#booksite-image.}
  image="heaven-booksite:verify-$revision-${suffix%.tar.gz}"
  image_identity=
  cleanup_verification() {
    local status=$?
    local observed
    rm -f -- "$archive" || { if ((status == 0)); then status=1; fi; }
    if [[ -n "$image_identity" ]] &&
      observed=$(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null) &&
      [[ "$observed" == "$image_identity" ]]; then
      docker image rm --no-prune "$image" >/dev/null || { if ((status == 0)); then status=1; fi; }
    fi
    exit "$status"
  }
  trap cleanup_verification EXIT
fi
docker build --build-arg "BOOKSITE_SOURCE_SHA=$revision" -t "$image" .
if ! "$retain_archive"; then
  image_identity=$(docker image inspect --format '{{.Id}}' "$image")
fi
docker image save "$image" | gzip -n > "$archive"
if "$retain_archive"; then
  docker image rm "$image"
else
  docker image rm --no-prune "$image"
fi
docker image load --input "$archive"
node scripts/smoke-https.mjs "$revision" --image "$image"
bash scripts/smoke-image.sh "$image" "$revision"
