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

expect_storage_refusal() {
  container=$(docker run --init -d "$@" "$image")
  test "$(timeout 10 docker wait "$container")" = 1
  docker logs "$container" 2>&1 | grep -F 'Mount writable chapter storage outside the Booksite container.' >/dev/null
  docker rm "$container" >/dev/null
  container=
}

expect_storage_refusal
expect_storage_refusal --tmpfs /data:rw,uid=1000,gid=1000,mode=0700
expect_storage_refusal --volume "$volume:/data:ro"

start() {
  container=$(docker run --init --rm -d --read-only --volume "$volume:/data" -p 127.0.0.1::4173 "$@" "$image")
  address=$(docker port "$container" 4173/tcp)
  [[ "$address" =~ ^127[.]0[.]0[.]1:[0-9]+$ ]]
  url="http://$address"
  curl --fail --silent --show-error --retry 10 --retry-connrefused --max-time 5 "$url/healthz" >/dev/null
  curl --fail --silent --show-error --max-time 5 "$url/version.json" |
    python3 -c 'import json, sys
value = json.load(sys.stdin)
if value != {"repository": "fengie/heaven_booksite", "sha": sys.argv[1]}:
    raise SystemExit("The served Booksite revision does not match the image revision.")' "$revision"
}

origin=https://booksite-smoke.example.test
token=$(openssl rand -hex 24)
start --env "BOOKSITE_OWNER_TOKEN=$token" --env "BOOKSITE_ORIGIN=$origin" \
  --env "BOOKSITE_SOURCE_SHA=0000000000000000000000000000000000000000"
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$url/studio")" = 401
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" \
  --data-urlencode "slug=smoke-chapter" --data-urlencode "number=1" \
  --data-urlencode "title=Smoke chapter" --data-urlencode "body=Synthetic publishing witness." \
  --data-urlencode "revision=" --data-urlencode "intent=publish" "$url/studio")" = 303

docker stop "$container" >/dev/null
container=
start
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$url/studio")" = 503
chapter=$(curl --fail --silent --show-error --max-time 5 "$url/read/smoke-chapter")
[[ "$chapter" == *"Synthetic publishing witness."* ]]
printf '%s\n' 'Booksite image revision, studio access and chapter persistence verified.'
