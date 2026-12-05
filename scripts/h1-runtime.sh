#!/usr/bin/env bash
set -euo pipefail

[[ $# == 2 && "$1" =~ ^(apply|verify)$ && "$2" =~ ^[a-f0-9]{40}$ ]] || exit 2
revision=$2
host=/var/lib/heaven-booksite
unset NODE_OPTIONS NODE_PATH NODE_TLS_REJECT_UNAUTHORIZED NODE_USE_ENV_PROXY DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
export PATH="$host/bin:/usr/bin:/bin"
export DOCKER_HOST=unix:///var/run/docker.sock
export BOOKSITE_PORT=14173
local_origin=https://localhost:14443
export BOOKSITE_COMPOSE_PROJECT=heaven-booksite-local BOOKSITE_CHAPTER_VOLUME=heaven-booksite-local-chapters
export NODE_EXTRA_CA_CERTS="$host/local-ca.crt"

if ! [[ -O "$host" && ! -L "$host" && -f "$NODE_EXTRA_CA_CERTS" && ! -L "$NODE_EXTRA_CA_CERTS" ]] ||
    ! diff -q --strip-trailing-cr deploy/Caddyfile.local "$host/Caddyfile" >/dev/null; then
  printf 'The existing Heaven1 Booksite local HTTPS installation is unavailable or its configuration changed.\n' >&2
  exit 1
fi

container="$BOOKSITE_COMPOSE_PROJECT-booksite-1"
origin_setting=$(docker inspect --type container --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BOOKSITE_ORIGIN"}}{{println .}}{{end}}{{end}}' "$container")
if ! [[ "$origin_setting" == BOOKSITE_ORIGIN=* && "$origin_setting" != *$'\n'* ]]; then
  printf 'The installed Heaven1 Booksite must declare exactly one HTTPS origin.\n' >&2
  exit 1
fi
configured_origin=${origin_setting#BOOKSITE_ORIGIN=}
node --input-type=module -e 'import { httpsOrigin } from "./scripts/check-deployed-revision.mjs"; httpsOrigin(process.argv[1]);' -- "$configured_origin"
export BOOKSITE_ORIGIN="$configured_origin"

readback() {
  node scripts/check-deployed-revision.mjs "$local_origin" "$revision" --check-hosted
}

if [[ "$1" == verify ]]; then
  readback
  exit
fi

fingerprint() {
  local identity
  identity=$(docker inspect --type container --format '{{.State.Running}} {{.Image}} {{.Id}} {{range .Mounts}}{{if eq .Destination "/data"}}{{.Type}}:{{.Name}}{{end}}{{end}}' \
    "$container") || return 1
  [[ "$identity" =~ ^true\ sha256:[a-f0-9]{64}\ [a-f0-9]{64}\ volume:heaven-booksite-local-chapters$ ]] || return 1
  printf '%s %s %s\n' "$revision" "$configured_origin" "$identity"
}

receipt="$host/toolbox-verified-container"
if [[ -f "$receipt" && ! -L "$receipt" && -O "$receipt" && "$(stat -c %a -- "$receipt")" == 600 ]] &&
    current=$(fingerprint) && [[ "$current" == "$(cat -- "$receipt")" ]] && readback; then
  exit 0
fi

token="$host/owner-token"
if ! [[ -f "$token" && ! -L "$token" && -O "$token" && "$(stat -c %a -- "$token")" == 600 ]]; then
  printf 'The existing Heaven1 studio credential is unavailable.\n' >&2
  exit 1
fi
BOOKSITE_OWNER_TOKEN="$(cat -- "$token")" node scripts/rollout-main.mjs "$host/releases" --expected-main "$revision"
current=$(fingerprint)
readback
umask 077
staged_receipt=$(mktemp "$host/.verified-container.XXXXXX")
trap 'rm -f -- "$staged_receipt"' EXIT
printf '%s\n' "$current" > "$staged_receipt"
mv -T -- "$staged_receipt" "$receipt"
