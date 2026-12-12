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
unset BOOKSITE_DIRECT_INGRESS BOOKSITE_OWNER_ORIGIN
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
access_setting=$(docker inspect --type container --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BOOKSITE_ACCESS_MODE"}}{{println .}}{{end}}{{end}}' "$container")
case "$access_setting" in
  ''|BOOKSITE_ACCESS_MODE=public) export BOOKSITE_ACCESS_MODE=public ;;
  BOOKSITE_ACCESS_MODE=invite-only|BOOKSITE_ACCESS_MODE=guest)
    export BOOKSITE_ACCESS_MODE="${access_setting#BOOKSITE_ACCESS_MODE=}" ;;
  *) printf 'The installed Booksite has an invalid access mode.\n' >&2; exit 1 ;;
esac

# Recover installed settings, never enable ingress from the caller's environment.
direct_setting=$(docker inspect --type container --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BOOKSITE_DIRECT_INGRESS"}}{{println .}}{{end}}{{end}}' "$container")
owner_setting=$(docker inspect --type container --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BOOKSITE_OWNER_ORIGIN"}}{{println .}}{{end}}{{end}}' "$container")
case "$direct_setting" in
  ''|BOOKSITE_DIRECT_INGRESS=false)
    if [[ -n "$owner_setting" && "$owner_setting" != BOOKSITE_OWNER_ORIGIN= ]]; then
      printf 'The installed Booksite owner route requires explicit reconciliation.\n' >&2
      exit 1
    fi ;;
  BOOKSITE_DIRECT_INGRESS=true)
    if [[ "$owner_setting" != "BOOKSITE_OWNER_ORIGIN=$local_origin" ||
          "$configured_origin" == "$local_origin" || "$BOOKSITE_ACCESS_MODE" == public ]]; then
      printf 'The installed direct ingress must retain its private local Studio and app access mode.\n' >&2
      exit 1
    fi
    export BOOKSITE_DIRECT_INGRESS=true BOOKSITE_OWNER_ORIGIN="$local_origin" ;;
  *) printf 'The installed Booksite has an invalid direct ingress mode.\n' >&2; exit 1 ;;
esac

fingerprint() {
  local identity observed_direct observed_owner observed_access binding
  identity=$(docker inspect --type container --format '{{.State.Running}} {{.Image}} {{.Id}} {{range .Mounts}}{{if eq .Destination "/data"}}{{if .RW}}{{.Type}}:{{.Name}}{{else}}readonly{{end}}{{end}}{{end}}' \
    "$container") || return 1
  [[ "$identity" =~ ^true\ sha256:[a-f0-9]{64}\ [a-f0-9]{64}\ volume:heaven-booksite-local-chapters$ ]] || return 1
  observed_direct=$(docker inspect --type container --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BOOKSITE_DIRECT_INGRESS"}}{{println .}}{{end}}{{end}}' "$container") &&
    observed_owner=$(docker inspect --type container --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BOOKSITE_OWNER_ORIGIN"}}{{println .}}{{end}}{{end}}' "$container") &&
    observed_access=$(docker inspect --type container --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BOOKSITE_ACCESS_MODE"}}{{println .}}{{end}}{{end}}' "$container") &&
    binding=$(docker inspect --type container --format '{{range index .NetworkSettings.Ports "4174/tcp"}}{{.HostIp}}:{{.HostPort}}{{println}}{{end}}' "$container") || return 1
  [[ "$observed_access" == "BOOKSITE_ACCESS_MODE=$BOOKSITE_ACCESS_MODE" ||
     ( -z "$observed_access" && "$BOOKSITE_ACCESS_MODE" == public ) ]] || return 1
  [[ "$observed_owner" == "BOOKSITE_OWNER_ORIGIN=${BOOKSITE_OWNER_ORIGIN:-}" ||
     ( -z "$observed_owner" && -z "${BOOKSITE_OWNER_ORIGIN:-}" ) ]] || return 1
  if [[ "${BOOKSITE_DIRECT_INGRESS:-false}" == true ]]; then
    [[ "$observed_direct" == BOOKSITE_DIRECT_INGRESS=true && "$binding" == 127.0.0.1:14174 ]] || return 1
  else
    [[ ( -z "$observed_direct" || "$observed_direct" == BOOKSITE_DIRECT_INGRESS=false ) && -z "$binding" ]] || return 1
  fi
  printf '%s %s %s %s %s\n' "$revision" "$configured_origin" "$identity" "${BOOKSITE_DIRECT_INGRESS:-false}" "${BOOKSITE_OWNER_ORIGIN:-}"
}

readback() {
  local before proof after
  if ! before=$(fingerprint); then
    printf 'Booksite does not have its expected writable chapter volume attached.\n' >&2
    return 1
  fi
  proof=$(node scripts/check-deployed-revision.mjs "$local_origin" "$1" --check-hosted) || return 1
  if ! after=$(fingerprint) || [[ "$before" != "$after" ]]; then
    printf 'Booksite container or chapter volume changed during verification.\n' >&2
    return 1
  fi
  printf '%s\n' "$proof"
}

if [[ "$1" == verify ]]; then
  readback "$revision"
  exit
fi

apply_receipt() {
  printf '{"host":"HEAVEN","status":"%s","source_sha":"%s","installed_sha":"%s"}\n' "$1" "$revision" "$2"
}

receipt="$host/toolbox-verified-container"
if [[ -f "$receipt" && ! -L "$receipt" && -O "$receipt" && "$(stat -c %a -- "$receipt")" == 600 ]] &&
    current=$(fingerprint) && [[ "$current" == "$(cat -- "$receipt")" ]] && readback "$revision" >/dev/null; then
  apply_receipt CURRENT "$revision"
  exit 0
fi

token="$host/owner-token"
if ! [[ -f "$token" && ! -L "$token" && -O "$token" && "$(stat -c %a -- "$token")" == 600 ]]; then
  printf 'The existing Heaven1 studio credential is unavailable.\n' >&2
  exit 1
fi
previous=$(node --input-type=module -e 'import { observeBackendRevision } from "./scripts/check-deployed-revision.mjs"; process.stdout.write(await observeBackendRevision(process.env.BOOKSITE_PORT));')
rollout_status=0
BOOKSITE_OWNER_TOKEN="$(cat -- "$token")" node scripts/rollout-main.mjs "$host/releases" "$previous" --expected-main "$revision" --managed-cache >/dev/null || rollout_status=$?
if [[ "$rollout_status" == 75 && "$previous" != "$revision" ]]; then
  readback "$previous" >/dev/null
  apply_receipt RELEASE_PENDING "$previous"
  exit 0
fi
if [[ "$rollout_status" != 0 ]]; then exit "$rollout_status"; fi
current=$(fingerprint)
readback "$revision" >/dev/null
umask 077
staged_receipt=$(mktemp "$host/.verified-container.XXXXXX")
trap 'rm -f -- "$staged_receipt"' EXIT
printf '%s\n' "$current" > "$staged_receipt"
mv -T -- "$staged_receipt" "$receipt"
if [[ "$previous" == "$revision" ]]; then
  apply_receipt CURRENT "$revision"
else
  apply_receipt DEPLOYED "$revision"
fi
