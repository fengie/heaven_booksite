#!/usr/bin/env bash
set -euo pipefail

image=$1
revision=$2
[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
test "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image")" = "$revision"

volume=$(docker volume create)
container=
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null || true; fi
  docker volume rm "$volume" >/dev/null
}
trap cleanup EXIT

expect_startup_refusal() {
  local message=$1
  shift
  container=$(docker run --init --network none -d "$@" "$image")
  if [[ "$(timeout 10 docker wait "$container")" != 1 ]] ||
    ! docker logs "$container" 2>&1 | grep -F "$message" >/dev/null; then
    printf 'Expected startup refusal: %s\n' "$message" >&2
    docker logs "$container" >&2 || true
    return 1
  fi
  docker rm "$container" >/dev/null
  container=
}

storage_message='Mount writable chapter storage outside the Booksite container.'
expect_startup_refusal "$storage_message"
expect_startup_refusal "$storage_message" --tmpfs /data:rw,uid=1000,gid=1000,mode=0700
expect_startup_refusal "$storage_message" --volume "$volume:/data:ro,nocopy"

chapterMount="$volume:/data:nocopy"
docker run --rm --network none --user 0:0 --entrypoint sh --volume "$chapterMount" "$image" \
  -c 'chown 0:0 /data && chmod 0700 /data'
expect_startup_refusal 'Chapter storage is not readable and writable by Booksite.' --volume "$chapterMount"

start() {
  container=$(docker run --init --rm -d --read-only --volume "$chapterMount" -p 127.0.0.1::4173 "$@" "$image")
  address=$(docker port "$container" 4173/tcp)
  [[ "$address" =~ ^127[.]0[.]0[.]1:[0-9]+$ ]]
  url="http://$address"
  # Docker can publish the port before Node listens, which resets the first connection.
  if ! curl --fail --silent --show-error --retry 10 --retry-delay 1 --retry-max-time 15 \
    --retry-all-errors --max-time 2 "$url/healthz" >/dev/null; then
    docker logs "$container" >&2 || true
    return 1
  fi
  curl --fail --silent --show-error --max-time 5 "$url/version.json" |
    python3 -c 'import json, sys
value = json.load(sys.stdin)
if value != {"repository": "fengie/heaven_booksite", "sha": sys.argv[1]}:
    raise SystemExit("The served Booksite revision does not match the image revision.")' "$revision"
}

origin=https://booksite-smoke.example.test
token=$(openssl rand -hex 24)
expect_startup_refusal 'The studio requires an exact HTTPS origin outside a loopback preview.' \
  --volume "$chapterMount" --env "BOOKSITE_OWNER_TOKEN=$token" --env 'BOOKSITE_ORIGIN=http://127.0.0.1:4173'
start --user 0:0 --env "BOOKSITE_OWNER_TOKEN=$token" --env "BOOKSITE_ORIGIN=$origin" \
  --env "BOOKSITE_SOURCE_SHA=0000000000000000000000000000000000000000"
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$url/studio")" = 401
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" \
  --data-urlencode "slug=smoke-chapter" --data-urlencode "number=1" \
  --data-urlencode "title=Smoke chapter" --data-urlencode "body=Synthetic publishing witness." \
  --data-urlencode "revision=" --data-urlencode "intent=publish" "$url/studio")" = 303
docker exec --user 1000:1000 "$container" node -e \
  'const file = require("node:fs").statSync("/data/smoke-chapter.json"); if (file.uid !== 1000 || file.gid !== 1000 || (file.mode & 0o777) !== 0o600) process.exit(1);'

draft_revision=$(docker exec --user 1000:1000 "$container" node -p 'require("/data/smoke-chapter.json").revision')
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" \
  --data-urlencode "slug=smoke-chapter" --data-urlencode "number=1" \
  --data-urlencode "title=Smoke chapter" --data-urlencode "body=Synthetic private revision." \
  --data-urlencode "revision=$draft_revision" --data-urlencode "intent=draft" "$url/studio")" = 303

docker stop "$container" >/dev/null
container=
start --env "BOOKSITE_OWNER_TOKEN=$token" --env "BOOKSITE_ORIGIN=$origin"
preview=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" "$url/studio?chapter=smoke-chapter&view=preview")
[[ "$preview" == *"Synthetic private revision."* ]]
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$url/studio?chapter=smoke-chapter&view=preview")" = 401

docker stop "$container" >/dev/null
container=
start
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$url/studio")" = 503
chapter=$(curl --fail --silent --show-error --max-time 5 "$url/read/smoke-chapter")
[[ "$chapter" == *"Synthetic publishing witness."* ]]
[[ "$chapter" != *"Synthetic private revision."* ]]
printf '%s\n' 'Booksite image revision, studio access and chapter persistence verified.'
