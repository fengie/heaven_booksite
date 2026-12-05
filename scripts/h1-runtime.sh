#!/usr/bin/env bash
set -euo pipefail

[[ $# == 2 && "$1" =~ ^(apply|verify)$ && "$2" =~ ^[a-f0-9]{40}$ ]] || exit 2
revision=$2
host=/var/lib/heaven-booksite
unset NODE_OPTIONS NODE_PATH NODE_TLS_REJECT_UNAUTHORIZED NODE_USE_ENV_PROXY DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
export PATH="$host/bin:/usr/bin:/bin"
export DOCKER_HOST=unix:///var/run/docker.sock
export BOOKSITE_PORT=14173 BOOKSITE_ORIGIN=https://localhost:14443
export BOOKSITE_COMPOSE_PROJECT=heaven-booksite-local BOOKSITE_CHAPTER_VOLUME=heaven-booksite-local-chapters
export NODE_EXTRA_CA_CERTS="$host/local-ca.crt"

if ! [[ -O "$host" && ! -L "$host" && -f "$NODE_EXTRA_CA_CERTS" && ! -L "$NODE_EXTRA_CA_CERTS" ]] ||
    ! diff -q --strip-trailing-cr deploy/Caddyfile.local "$host/Caddyfile" >/dev/null; then
  printf 'The existing Heaven1 Booksite local HTTPS installation is unavailable or its configuration changed.\n' >&2
  exit 1
fi

if [[ "$1" == verify ]]; then
  node scripts/check-deployed-revision.mjs "http://127.0.0.1:$BOOKSITE_PORT" "$revision" --check-backend >/dev/null
  exec node scripts/check-deployed-revision.mjs "$BOOKSITE_ORIGIN" "$revision"
fi

token="$host/owner-token"
if ! [[ -f "$token" && ! -L "$token" && -O "$token" && "$(stat -c %a -- "$token")" == 600 ]]; then
  printf 'The existing Heaven1 studio credential is unavailable.\n' >&2
  exit 1
fi
export BOOKSITE_OWNER_TOKEN="$(cat -- "$token")"
exec node scripts/rollout-main.mjs "$host/releases" --expected-main "$revision"
