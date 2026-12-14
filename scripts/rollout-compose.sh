#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf 'Usage: bash scripts/rollout-compose.sh [--verify-https] CANDIDATE_ARCHIVE CANDIDATE_SHA PREVIOUS_ARCHIVE PREVIOUS_SHA\n       bash scripts/rollout-compose.sh [--verify-https] --initial CANDIDATE_ARCHIVE CANDIDATE_SHA\n       bash scripts/rollout-compose.sh --change-origin CURRENT_ARCHIVE CURRENT_SHA PREVIOUS_ORIGIN\n       bash scripts/rollout-compose.sh --verify-current CURRENT_ARCHIVE CURRENT_SHA\n       bash scripts/rollout-compose.sh --backup CURRENT_ARCHIVE CURRENT_SHA PRIVATE_BACKUP.tar.gz\n' >&2
  exit 2
}

verify_https=false
if [[ "${1:-}" == --verify-https ]]; then
  verify_https=true
  shift
fi

managed_cache=
if [[ "${1:-}" == --managed-cache ]]; then
  [[ "$verify_https" == true && $# == 6 && -n "$2" ]] || usage
  managed_cache=$2
  shift 2
fi

initial=false
change_origin=false
verify_current=false
backup=false
if [[ "${1:-}" == --initial ]]; then
  initial=true
  shift
  [[ $# == 2 ]] || usage
elif [[ "${1:-}" == --change-origin ]]; then
  change_origin=true
  verify_https=true
  shift
  [[ $# == 3 ]] || usage
elif [[ "${1:-}" == --verify-current ]]; then
  verify_current=true
  verify_https=true
  shift
  [[ $# == 2 ]] || usage
elif [[ "${1:-}" == --backup ]]; then
  backup=true
  verify_https=true
  shift
  [[ $# == 3 ]] || usage
else
  [[ $# == 4 && "$4" =~ ^[a-f0-9]{40}$ && "$2" != "$4" ]] || usage
fi
[[ "$2" =~ ^[a-f0-9]{40}$ ]] || usage

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
candidate_sha=$2
project=${BOOKSITE_COMPOSE_PROJECT:-heaven-booksite}
port=${BOOKSITE_PORT:-4173}
if [[ ! "$project" =~ ^[a-z0-9][a-z0-9_-]*$ || ! "$port" =~ ^[1-9][0-9]{0,4}$ ]] || ((port > 65535)); then
  printf 'Set a valid Compose project name and loopback port.\n' >&2
  exit 2
fi
: "${BOOKSITE_CHAPTER_VOLUME:?Set the existing private chapter volume}"
if [[ ! "$BOOKSITE_CHAPTER_VOLUME" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]]; then
  printf 'Set a valid private Docker volume name.\n' >&2
  exit 2
fi
: "${BOOKSITE_ORIGIN:?Set the configured public HTTPS origin}"
: "${BOOKSITE_OWNER_TOKEN:?Load the existing studio credential from the host secret store}"
candidate_origin=$BOOKSITE_ORIGIN
compose_files=(-f "$root/compose.yaml")
case "${BOOKSITE_DIRECT_INGRESS:-false}" in
  false) ;;
  true)
    if [[ "${BOOKSITE_ACCESS_MODE:-public}" != guest && "${BOOKSITE_ACCESS_MODE:-public}" != invite-only ]]; then
      printf 'Direct ingress requires guest or invite-only mode.\n' >&2
      exit 2
    fi
    : "${BOOKSITE_OWNER_ORIGIN:?Direct ingress requires the private loopback HTTPS Studio origin}"
    compose_files+=(-f "$root/deploy/compose.direct-ipv4.yaml") ;;
  *) printf 'Set a valid direct ingress mode.\n' >&2; exit 2 ;;
esac
if "$change_origin"; then
  previous_origin=$3
  if [[ "$previous_origin" == "$candidate_origin" ]]; then
    printf 'Set distinct previous and candidate HTTPS origins.\n' >&2
    exit 2
  fi
fi
backend="http://127.0.0.1:$port"

lock_dir="${XDG_STATE_HOME:-$HOME/.local/state}/heaven-booksite"
(umask 077; mkdir -p -- "$lock_dir")
if [[ ! -O "$lock_dir" || -L "$lock_dir" ]]; then
  printf 'Use a Booksite rollout state directory owned by the deployment account.\n' >&2
  exit 1
fi
chmod 0700 -- "$lock_dir"
exec 9>> "$lock_dir/$project.lock"
if ! flock -n 9; then
  printf 'A rollout is already running for Compose project %s.\n' "$project" >&2
  exit 1
fi
exec 8>> "$lock_dir/volume.$BOOKSITE_CHAPTER_VOLUME.lock"
if ! flock -n 8; then
  printf 'A rollout is already using the private chapter volume.\n' >&2
  exit 1
fi

archives=("$1")
if ! "$initial" && ! "$change_origin" && ! "$verify_current" && ! "$backup"; then
  archives+=("$3")
fi
if [[ -n "$managed_cache" ]]; then
  node "$root/scripts/managed-image-cache.mjs" --assert-managed "$project:$BOOKSITE_CHAPTER_VOLUME" "$managed_cache" "${archives[@]}"
else
  node "$root/scripts/managed-image-cache.mjs" --assert-scope "$project:$BOOKSITE_CHAPTER_VOLUME" "${archives[@]}"
fi
candidate=$(node "$root/scripts/import-verified-image.mjs" "$1" "$candidate_sha")

compose() {
  local image=$1
  shift
  BOOKSITE_IMAGE="$image" docker compose "${compose_files[@]}" -p "$project" "$@"
}

check_volume_owner() {
  local image=$1 container mounts
  container=$(compose "$image" ps -q booksite) &&
    mounts=$(docker ps --no-trunc --quiet --filter "volume=$BOOKSITE_CHAPTER_VOLUME") || return 1
  if [[ -n "$mounts" && "$mounts" != "$container" ]]; then
    printf 'The private chapter volume is mounted by another running container.\n' >&2
    return 1
  fi
}

verify_backend() {
  local image=$1 revision=$2 container running_image expected_image mount configured_origin
  container=$(compose "$image" ps -q booksite) &&
    [[ "$container" =~ ^[a-f0-9]{12,64}$ ]] &&
    expected_image=$(docker image inspect --format '{{.Id}}' "$image") &&
    running_image=$(docker inspect --format '{{.Image}}' "$container") &&
    test "$running_image" = "$expected_image" &&
    mount=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Type}}:{{.Name}}{{end}}{{end}}' "$container") &&
    test "$mount" = "volume:$BOOKSITE_CHAPTER_VOLUME" || return 1
  configured_origin=$(docker inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BOOKSITE_ORIGIN"}}{{.}}{{end}}{{end}}' "$container") &&
    test "$configured_origin" = "BOOKSITE_ORIGIN=$BOOKSITE_ORIGIN" || return 1
  local direct owner binding access
  direct=$(docker inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BOOKSITE_DIRECT_INGRESS"}}{{.}}{{end}}{{end}}' "$container") &&
    owner=$(docker inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BOOKSITE_OWNER_ORIGIN"}}{{.}}{{end}}{{end}}' "$container") &&
    access=$(docker inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "BOOKSITE_ACCESS_MODE"}}{{.}}{{end}}{{end}}' "$container") &&
    binding=$(docker inspect --format '{{range index .NetworkSettings.Ports "4174/tcp"}}{{.HostIp}}:{{.HostPort}}{{println}}{{end}}' "$container") || return 1
  [[ "$access" == "BOOKSITE_ACCESS_MODE=${BOOKSITE_ACCESS_MODE:-public}" ||
     ( -z "$access" && "${BOOKSITE_ACCESS_MODE:-public}" == public ) ]] || return 1
  [[ "$owner" == "BOOKSITE_OWNER_ORIGIN=${BOOKSITE_OWNER_ORIGIN:-}" ||
     ( -z "$owner" && -z "${BOOKSITE_OWNER_ORIGIN:-}" ) ]] || return 1
  if [[ "${BOOKSITE_DIRECT_INGRESS:-false}" == true ]]; then
    [[ "$direct" == BOOKSITE_DIRECT_INGRESS=true && "$binding" == 127.0.0.1:14174 ]] || return 1
  else
    [[ ( -z "$direct" || "$direct" == BOOKSITE_DIRECT_INGRESS=false ) && -z "$binding" ]] || return 1
  fi
  node "$root/scripts/check-deployed-revision.mjs" "$backend" "$revision" --check-backend || return 1
  verified_image_id=$running_image
}

verify_release() {
  local image=$1 revision=$2
  shift 2
  verify_backend "$image" "$revision" || return 1
  if "$verify_https"; then
    BOOKSITE_OWNER_TOKEN= node "$root/scripts/check-deployed-revision.mjs" "$BOOKSITE_ORIGIN" "$revision" "$@" || return 1
  fi
}

wait_for_release() {
  # Docker can accept and reset a host connection before Node binds the
  # container port. Check the listener once per start, including rollback.
  if ! compose "$1" exec -T booksite node --input-type=module -e '
    import { connect } from "node:net";
    import { once } from "node:events";
    import { setTimeout as delay } from "node:timers/promises";
    const deadline = setTimeout(() => process.exit(1), 15000);
    for (;;) {
      const socket = connect(4173, "127.0.0.1");
      try {
        await once(socket, "connect");
        clearTimeout(deadline);
        break;
      } catch (error) {
        if (error.code !== "ECONNREFUSED") throw error;
        await delay(100);
      } finally {
        socket.destroy();
      }
    }
  '; then
    printf 'Booksite listener unavailable for %s. Check container startup and Compose exec access.\n' "$2" >&2
    return 1
  fi
  curl --fail --silent --show-error --retry 10 --retry-delay 1 --retry-max-time 15 \
      --retry-all-errors --max-time 2 "$backend/healthz" >/dev/null &&
    verify_release "$@"
}

replace_release() {
  compose "$1" up -d booksite && wait_for_release "$@"
}

backup_volume() (
  local destination=$1 parent mode stage remaining restart_needed=false
  parent=$(dirname -- "$destination")
  if [[ "$destination" != /*.tar.gz || ! -d "$parent" || ! -O "$parent" || -L "$parent" ||
        -e "$destination" || -L "$destination" ]]; then
    printf 'Use a new absolute .tar.gz path in an owned private backup directory.\n' >&2
    exit 2
  fi
  mode=$(stat -c %a -- "$parent")
  if (((8#$mode & 077) != 0)); then
    printf 'Set the backup directory to owner-only permissions.\n' >&2
    exit 2
  fi
  check_volume_owner "$candidate"
  verify_release "$candidate" "$candidate_sha"
  umask 077
  stage=$(mktemp -- "$parent/.booksite-backup.XXXXXXXX")
  cleanup_backup() {
    local status=$?
    rm -f -- "$stage" || status=1
    if "$restart_needed"; then
      if ! compose "$candidate" start booksite || ! wait_for_release "$candidate" "$candidate_sha"; then
        printf 'Booksite restart could not be verified after the backup.\n' >&2
        status=1
      fi
    fi
    exit "$status"
  }
  trap cleanup_backup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  restart_needed=true
  compose "$candidate" stop booksite
  remaining=$(docker ps --no-trunc --quiet --filter "volume=$BOOKSITE_CHAPTER_VOLUME")
  if [[ -n "$remaining" ]]; then
    printf 'The chapter volume is still mounted by a running container.\n' >&2
    exit 1
  fi
  docker run --rm --network none --user 1000:1000 --read-only --cap-drop ALL \
    --security-opt no-new-privileges --mount "type=volume,src=$BOOKSITE_CHAPTER_VOLUME,dst=/data,readonly" \
    --entrypoint tar "$candidate" -czf - -C /data . > "$stage"
  tar -tzf "$stage" >/dev/null
  ln -T -- "$stage" "$destination"
  compose "$candidate" start booksite
  wait_for_release "$candidate" "$candidate_sha"
  restart_needed=false
  printf 'Saved a private chapter-volume backup and verified Booksite release %s after restart.\n' "$candidate_sha"
)

if "$backup"; then
  backup_volume "$3"
  exit 0
fi

if "$verify_current"; then
  if check_volume_owner "$candidate" && verify_release "$candidate" "$candidate_sha"; then
    printf 'Booksite release %s is current and verified.\n' "$candidate_sha"
    exit 0
  fi
  printf 'The current Booksite release could not be verified. No replacement was attempted.\n' >&2
  exit 1
fi

if "$initial"; then
  existing=$(compose "$candidate" ps --all --quiet booksite)
  if [[ -n "$existing" ]]; then
    printf 'Compose project %s already has a Booksite container. Use the replacement command for an existing release.\n' "$project" >&2
    exit 1
  fi
  if ! docker volume inspect "$BOOKSITE_CHAPTER_VOLUME" >/dev/null; then
    printf 'Prepare the private chapter volume before starting Booksite.\n' >&2
    exit 1
  fi
  check_volume_owner "$candidate" || exit 1
  if replace_release "$candidate" "$candidate_sha"; then
    printf 'Verified initial Booksite release %s on the private chapter volume.\n' "$candidate_sha"
    exit 0
  fi
  printf 'Initial Booksite verification failed. Inspect the project and keep its private chapter volume.\n' >&2
  exit 1
fi

previous_identity=
if "$change_origin"; then
  previous_sha=$candidate_sha
  previous=$candidate
else
  previous_sha=$4
  if [[ -n "$managed_cache" ]]; then
    previous_identity=$(node "$root/scripts/managed-image-cache.mjs" --identity "$managed_cache" "$3" "$previous_sha") || previous_identity=
  fi
  previous=$(node "$root/scripts/import-verified-image.mjs" "$3" "$previous_sha")
  previous_origin=$candidate_origin
fi
if ! BOOKSITE_ORIGIN="$previous_origin" verify_release "$previous" "$previous_sha"; then
  printf 'The running Booksite failed previous-release verification. No replacement was attempted.\n' >&2
  exit 1
fi
previous_image_id=$verified_image_id
check_volume_owner "$previous" || exit 1
origin_check=()
if "$change_origin"; then
  BOOKSITE_OWNER_TOKEN= node "$root/scripts/check-deployed-revision.mjs" "$candidate_origin" "$candidate_sha" || exit 1
  origin_check=(--check-canonical)
fi

restore_previous() {
  if check_volume_owner "$previous" && BOOKSITE_ORIGIN="$previous_origin" replace_release "$previous" "$previous_sha" "${origin_check[@]}"; then
    printf 'Restored and verified Booksite release %s.\n' "$previous_sha" >&2
  else
    printf 'Rollback could not be verified. Check release %s and the original volume.\n' "$previous_sha" >&2
  fi
}

trap 'restore_previous; exit 130' INT
trap 'restore_previous; exit 143' TERM
if replace_release "$candidate" "$candidate_sha" "${origin_check[@]}"; then
  trap - INT TERM
  if [[ -n "$managed_cache" ]]; then
    # A cache problem cannot undo a verified deployment. Later replacements retry retirement.
    node "$root/scripts/managed-image-cache.mjs" "$managed_cache" "$candidate_sha" "$previous_sha" \
      "$project:$BOOKSITE_CHAPTER_VOLUME" "$previous_identity" "$previous_image_id" || :
  fi
  printf 'Verified Booksite release %s on the existing chapter volume.\n' "$candidate_sha"
else
  trap - INT TERM
  restore_previous
  exit 1
fi
