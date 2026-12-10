#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 && $# != 4 ]]; then
  printf 'Usage: %s IMAGE REVISION [PREVIOUS_IMAGE PREVIOUS_REVISION]\n' "$0" >&2
  exit 2
fi
image=$1
revision=$2
previous_image=${3-}
previous_revision=${4-}
verify_image() {
  local tag=$1 sha=$2
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] &&
    test "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$tag")" = "$sha"
}
verify_image "$image" "$revision"
if [[ $# == 4 ]]; then
  test "$previous_revision" != "$revision"
  verify_image "$previous_image" "$previous_revision"
fi

volume=$(docker volume create)
container=
restored_volume=
backup_directory=
manuscript_file=
compose=()
cleanup() {
  if ((${#compose[@]})); then "${compose[@]}" down >/dev/null || true; fi
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null || true; fi
  if [[ -n "$restored_volume" ]]; then docker volume rm "$restored_volume" >/dev/null; fi
  if [[ -n "$backup_directory" ]]; then
    rm -f "$backup_directory/chapters.tar"
    rmdir "$backup_directory"
  fi
  if [[ -n "$manuscript_file" ]]; then rm -f "$manuscript_file"; fi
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

verify_running_image() {
  local sha=$1
  address=$(docker port "$container" 4173/tcp)
  [[ "$address" =~ ^127[.]0[.]0[.]1:[0-9]+$ ]]
  url="http://$address"
  # Docker can publish the port before Node listens, which resets the first connection.
  if ! curl --fail --silent --show-error --retry 10 --retry-delay 1 --retry-max-time 15 \
    --retry-all-errors --max-time 2 "$url/healthz" >/dev/null; then
    docker logs "$container" >&2 || true
    return 1
  fi
  curl --fail --silent --show-error --max-time 5 "$url/app.webmanifest" |
    python3 -c 'import json, sys
manifest = json.load(sys.stdin)
if manifest["start_url"] != "/" or manifest["display"] != "standalone":
    raise SystemExit("The packaged Booksite install manifest is invalid.")'
  for icon_size in 180 192 512; do
    curl --fail --silent --show-error --max-time 5 --output /dev/null "$url/app-icon-$icon_size.png"
  done
  if [[ ${2-} == compose ]]; then
    node "$(dirname "$0")/check-deployed-revision.mjs" "$url" "$sha" --check-backend
    return
  fi
  curl --fail --silent --show-error --max-time 5 "$url/version.json" |
    python3 -c 'import json, sys
value = json.load(sys.stdin)
if value != {"repository": "fengie/heaven_booksite", "sha": sys.argv[1]}:
    raise SystemExit("The served Booksite revision does not match the image revision.")' "$sha"
}

start() {
  local tag=$1 sha=$2
  shift 2
  container=$(docker run --init --rm -d --read-only --volume "$chapterMount" -p 127.0.0.1::4173 "$@" "$tag")
  verify_running_image "$sha"
}

origin=https://booksite-smoke.example.test
token=$(openssl rand -hex 24)
expect_startup_refusal 'The studio requires an exact HTTPS origin outside a loopback preview.' \
  --volume "$chapterMount" --env "BOOKSITE_OWNER_TOKEN=$token" --env 'BOOKSITE_ORIGIN=http://127.0.0.1:4173'
start "$image" "$revision" --user 0:0 --env "BOOKSITE_OWNER_TOKEN=$token" --env "BOOKSITE_ORIGIN=$origin" \
  --env "BOOKSITE_SOURCE_SHA=0000000000000000000000000000000000000000"
test "$(curl --fail --silent --show-error --max-time 5 --output /dev/null --write-out '%{content_type}' \
  "$url/newsreader-16pt-regular.woff2")" = font/woff2
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$url/studio")" = 401
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" \
  --data-urlencode "slug=smoke-chapter" --data-urlencode "number=1" \
  --data-urlencode "title=Smoke chapter" --data-urlencode "body=Synthetic publishing witness." \
  --data-urlencode "revision=" --data-urlencode "intent=publish" "$url/studio")" = 303
verify_chapter_permissions() {
  docker exec --user 1000:1000 "$container" node -e \
    'const file = require("node:fs").statSync("/data/smoke-chapter.json"); if (file.uid !== 1000 || file.gid !== 1000 || (file.mode & 0o777) !== 0o600) process.exit(1);'
}
verify_chapter_permissions

draft_revision=$(docker exec --user 1000:1000 "$container" node -p 'require("/data/smoke-chapter.json").revision')
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" \
  --data-urlencode "slug=smoke-chapter" --data-urlencode "number=1" \
  --data-urlencode "title=Smoke chapter" --data-urlencode "body=Synthetic private revision." \
  --data-urlencode "revision=$draft_revision" --data-urlencode "intent=draft" "$url/studio")" = 303

docker stop "$container" >/dev/null
container=
start "$image" "$revision" --env "BOOKSITE_OWNER_TOKEN=$token" --env "BOOKSITE_ORIGIN=$origin"
verify_private_preview() {
  local preview_url="$url/studio?chapter=smoke-chapter&view=preview"
  local expected="${1:-Synthetic private revision.}"
  local preview
  preview=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" "$preview_url")
  [[ "$preview" == *"$expected"* ]]
  test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$preview_url")" = 401
}
verify_private_preview
verify_public_chapter() {
  local chapter
  chapter=$(curl --fail --silent --show-error --max-time 5 "$url/read/smoke-chapter")
  [[ "$chapter" == *"Synthetic publishing witness."* ]]
  [[ "$chapter" != *"Synthetic private revision."* ]]
  [[ "$chapter" != *"Synthetic unpublished alternative."* ]]
  [[ "$chapter" != *"Synthetic paired "* ]]
}

verify_public_chapter
draft_revision=$(docker exec --user 1000:1000 "$container" node -p 'require("/data/smoke-chapter.json").revision')
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" --data-urlencode "revision=$draft_revision" \
  --data-urlencode "name=Smoke alternative" --data-urlencode "from=saved" \
  "$url/studio?chapter=smoke-chapter&alternative=fork")" = 303
read -r alternative_id checkpoint < <(docker exec --user 1000:1000 "$container" node -p \
  'const a = require("/data/smoke-chapter.json").alternatives[0]; a.id + " " + a.revision')
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" --data-urlencode "id=$alternative_id" \
  --data-urlencode "revision=$checkpoint" --data-urlencode "name=Smoke alternative" \
  --data-urlencode "body=Synthetic unpublished alternative." "$url/studio?chapter=smoke-chapter&alternative=save")" = 303
verify_checkpoint() {
  local editor="${1-/studio}"
  local path="$url$editor?chapter=smoke-chapter&view=alternative-history&id=$alternative_id&checkpoint=$checkpoint"
  local previous
  previous=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" "$path")
  [[ "$previous" == *"Synthetic private revision."* ]]
  test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$path")" = 401
}
verify_checkpoint
manuscript_file=$(mktemp)
{
  printf 'Prologue\n\nSynthetic imported opening.'
  paragraph=$(printf '\346\226\207%.0s' {1..8500})
  for chapter in {2..54}; do
    printf '\n\n# Chapter %s: Smoke\n%s' "$chapter" "$paragraph"
  done
} > "$manuscript_file"
manuscript_route="$url/studio/novels?view=import-manuscript"
manuscript_fields=(--data-urlencode 'slug=smoke-manuscript' --data-urlencode 'title=Smoke manuscript'
  --data-urlencode 'synopsis=' --data-urlencode "source@$manuscript_file")
manuscript_proof=$(curl --fail --silent --show-error --max-time 15 --user "owner:$token" --header "Origin: $origin" \
  "${manuscript_fields[@]}" --data-urlencode 'action=preview' "$manuscript_route" |
  sed -nE 's/.*name="proof" value="([a-f0-9]{64})".*/\1/p')
[[ "$manuscript_proof" =~ ^[a-f0-9]{64}$ ]]
test "$(curl --silent --show-error --max-time 15 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" "${manuscript_fields[@]}" \
  --data-urlencode 'action=commit' --data-urlencode "proof=$manuscript_proof" "$manuscript_route")" = 303
verify_manuscript() {
  local source_route="$url/studio/novels/smoke-manuscript?view=import-source"
  curl --fail --silent --show-error --max-time 5 --user "owner:$token" "$source_route" | cmp -s "$manuscript_file" -
  curl --fail --silent --show-error --max-time 5 --user "owner:$token" "$url/studio/novels/smoke-manuscript" |
    grep -F 'chapter=chapter-54' >/dev/null
  test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$source_route")" = 401
  test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$url/novels/smoke-manuscript")" = 404
}
verify_manuscript

test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" --data-urlencode 'id=' --data-urlencode 'revision=' \
  --data-urlencode 'kind=rule' --data-urlencode 'title=Smoke worldbuilding rule' \
  --data-urlencode 'body=Synthetic private worldbuilding.' "$url/studio?view=worldbuilding")" = 303
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" --data-urlencode 'slug=smoke-edition' \
  --data-urlencode 'title=Smoke edition' --data-urlencode 'synopsis=' --data-urlencode 'forkFrom=.original' \
  "$url/studio/novels")" = 303
verify_edition() {
  local editor=/studio/novels/smoke-edition
  local base="$url$editor?chapter=smoke-chapter&view=fork-base"
  local versions="$url$editor?chapter=smoke-chapter&view=alternatives&left=draft&right=$alternative_id"
  local preview comparison
  preview=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" "$base")
  [[ "$preview" == *"Private edition base"* && "$preview" == *"Synthetic private revision."* ]]
  test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$base")" = 401
  comparison=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" "$versions")
  [[ "$comparison" == *"Smoke alternative"* && "$comparison" == *"Synthetic unpublished alternative."* ]]
  test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$versions")" = 401
  verify_checkpoint "$editor"
  test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
    "$url/novels/smoke-edition/read/smoke-chapter")" = 404
}
verify_edition
edition_pair='/studio/novels?view=editions&left=.original&right=smoke-edition'
proof=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" \
  "$url$edition_pair&leftChapter=smoke-chapter&rightChapter=smoke-chapter" |
  sed -n 's/.*name="proof" value="\([a-f0-9]\{64\}\)".*/\1/p')
if [[ ! "$proof" =~ ^[a-f0-9]{64}$ ]]; then
  printf '%s\n' 'No revision proof in the edition comparison.' >&2
  exit 1
fi
mapfile -t correspondence_response < <(curl --silent --show-error --max-time 5 --output /dev/null \
  --write-out '%{http_code}\n%header{location}\n' --user "owner:$token" --header "Origin: $origin" \
  --data-urlencode "proof=$proof" --data-urlencode 'name=Smoke correspondence' \
  --data-urlencode 'leftChapter=smoke-chapter' --data-urlencode 'rightChapter=smoke-chapter' "$url$edition_pair")
correspondence_path=${correspondence_response[1]-}
if [[ ${correspondence_response[0]-} != 303 || "$correspondence_path" != "$edition_pair&mapping="* ]]; then
  printf 'Could not save edition correspondence (HTTP %s).\n' "${correspondence_response[0]-unknown}" >&2
  exit 1
fi
verify_correspondence() {
  local comparison
  comparison=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" "$url$correspondence_path")
  [[ "$comparison" == *"Smoke correspondence"* && "$comparison" == *"matches the saved chapter revisions."* ]]
  test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
    "$url$correspondence_path")" = 401
  comparison=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" \
    "$url$edition_pair&worldbuilding=yes")
  [[ "$comparison" == *"Shared revision"* && "$comparison" == *"Synthetic private worldbuilding."* ]]
}
verify_correspondence
community_fixture=$(BOOKSITE_OWNER_TOKEN="$token" node "$(dirname "$0")/smoke-community.mjs" seed "$url" "$origin")

docker stop "$container" >/dev/null
container=
umask 077
backup_directory=$(mktemp -d)
backup="$backup_directory/chapters.tar"
docker run --rm --network none --read-only --entrypoint tar \
  --volume "$volume:/data:ro,nocopy" "$image" -C /data -cf - . > "$backup"
test -s "$backup"

restored_volume=$(docker volume create)
chapterMount="$restored_volume:/data:nocopy"
docker run --rm --network none --read-only --user 0:0 --entrypoint sh \
  --volume "$chapterMount" "$image" -ec 'chown 1000:1000 /data && chmod 0700 /data'
docker run --rm -i --network none --read-only --entrypoint sh \
  --volume "$chapterMount" "$image" -ec 'umask 077; exec tar --no-same-owner --no-same-permissions -C /data -xf -' < "$backup"

export BOOKSITE_CHAPTER_VOLUME="$restored_volume" BOOKSITE_PORT=0
export BOOKSITE_OWNER_TOKEN="$token" BOOKSITE_ORIGIN="$origin"
compose=(docker compose -f "$(dirname "$0")/../compose.yaml" -p "booksite-smoke-${restored_volume:0:16}")
verify_compose_release() {
  export BOOKSITE_IMAGE="$1"
  "${compose[@]}" up -d
  container=$("${compose[@]}" ps -q booksite)
  verify_running_image "$2" compose
  verify_public_chapter
  verify_private_preview
  verify_chapter_permissions
  if [[ "$1" == "$image" ]]; then verify_checkpoint; verify_edition; verify_correspondence; verify_manuscript; fi
}
verify_compose_release "$image" "$revision"
printf '%s' "$community_fixture" | BOOKSITE_OWNER_TOKEN="$token" node "$(dirname "$0")/smoke-community.mjs" verify "$url" "$origin"
unset community_fixture

if [[ -n "$previous_image" ]]; then
  verify_compose_release "$previous_image" "$previous_revision"
  verify_compose_release "$image" "$revision"
  printf 'Booksite Compose rollback verified %s and returned to %s with the same synthetic chapter volume.\n' \
    "$previous_revision" "$revision"
fi

# Open the recovered alternative in the normal editor without changing storage.
alternative_revision=$(docker exec --user 1000:1000 "$container" node -p \
  'require("/data/smoke-chapter.json").alternatives[0].revision')
copy_route="$url/studio?chapter=smoke-chapter&alternative=edit-draft"
copy_fields=(--data-urlencode "id=$alternative_id" --data-urlencode "revision=$alternative_revision"
  --data-urlencode "draftRevision=$draft_revision")
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --header "Origin: $origin" "${copy_fields[@]}" "$copy_route")" = 401
opened_copy=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" \
  --header "Origin: $origin" "${copy_fields[@]}" "$copy_route")
[[ "$opened_copy" == *'data-unsaved-draft-copy'* ]]
[[ "$opened_copy" != *'name="intent" value="publish"'* ]]
copied_body=$(sed -nE 's/.*<textarea name="body"[^>]*>(.*)<\/textarea>.*/\1/p' <<< "$opened_copy")
test "$copied_body" = 'Synthetic unpublished alternative.'
verify_private_preview
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" --data-urlencode "slug=smoke-chapter" \
  --data-urlencode 'number=1' --data-urlencode 'title=Smoke chapter' --data-urlencode "body=$copied_body" \
  --data-urlencode "revision=$draft_revision" --data-urlencode 'intent=draft' "$url/studio")" = 303
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" "${copy_fields[@]}" "$copy_route")" = 409
"${compose[@]}" restart booksite >/dev/null
verify_running_image "$revision" compose
verify_private_preview "$copied_body"
verify_public_chapter
printf '%s\n' 'Booksite saved the restored alternative as a private draft and retained the published chapter.'

# Save both alternatives on the restored volume. A stale right pane must not
# change the left pane, and the response must retain both submitted texts.
draft_revision=$(docker exec --user 1000:1000 "$container" node -p 'require("/data/smoke-chapter.json").revision')
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' \
  --user "owner:$token" --header "Origin: $origin" --data-urlencode "revision=$draft_revision" \
  --data-urlencode 'name=Second smoke alternative' --data-urlencode 'from=empty' \
  "$url/studio?chapter=smoke-chapter&alternative=fork")" = 303
read -r right_id right_revision < <(docker exec --user 1000:1000 "$container" node -p \
  'const a = require("/data/smoke-chapter.json").alternatives[1]; a.id + " " + a.revision')
pair="/studio?chapter=smoke-chapter&view=alternatives&left=$alternative_id&right=$right_id"
pair_fields=(--data-urlencode "left-id=$alternative_id" --data-urlencode "left-revision=$alternative_revision"
  --data-urlencode 'left-name=Smoke alternative' --data-urlencode 'left-body=Synthetic paired opening.'
  --data-urlencode "right-id=$right_id" --data-urlencode 'right-name=Second smoke alternative'
  --data-urlencode 'right-body=Synthetic paired ending.')
post_pair() {
  curl --silent --show-error --max-time 5 --write-out $'\n%{http_code}' \
    --user "owner:$token" --header "Origin: $origin" "${pair_fields[@]}" \
    --data-urlencode "right-revision=$1" "$url$pair&alternative=save-both"
}
stale_pair=$(post_pair "$alternative_revision")
[[ "$stale_pair" == *$'\n409' ]]
[[ "$stale_pair" == *'Unsaved left text'*'Synthetic paired opening.'*'Unsaved right text'*'Synthetic paired ending.'* ]]
unchanged_pair=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" "$url$pair")
[[ "$unchanged_pair" == *'Synthetic unpublished alternative.'* ]]
[[ "$unchanged_pair" != *'Synthetic paired '* ]]
saved_pair=$(post_pair "$right_revision")
[[ "$saved_pair" == *$'\n303' ]]
"${compose[@]}" restart booksite >/dev/null
verify_running_image "$revision" compose
saved_pair=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" "$url$pair")
[[ "$saved_pair" == *'Left text'*'Synthetic paired opening.'*'Right text'*'Synthetic paired ending.'* ]]
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$url$pair")" = 401
verify_public_chapter
printf '%s\n' 'Booksite recovered both saved alternatives after restart and preserved the public chapter.'

# Compare the current draft with an alternative on the restored volume.
# The saved draft revision has not changed since the two-alternative edit.
updated_alternative_revision=$(docker exec --user 1000:1000 "$container" node -p \
  'require("/data/smoke-chapter.json").alternatives[0].revision')
pair="/studio?chapter=smoke-chapter&view=alternatives&left=draft&right=$alternative_id"
pair_fields=(--data-urlencode 'left-id=draft' --data-urlencode "left-revision=$draft_revision"
  --data-urlencode 'left-name=Current saved draft' --data-urlencode 'left-body=Synthetic revised current draft.'
  --data-urlencode "right-id=$alternative_id" --data-urlencode 'right-name=Smoke alternative'
  --data-urlencode 'right-body=Synthetic revised paired alternative.')
stale_pair=$(post_pair "$alternative_revision")
[[ "$stale_pair" == *$'\n409' ]]
[[ "$stale_pair" == *'Unsaved left text'*'Synthetic revised current draft.'*'Unsaved right text'*'Synthetic revised paired alternative.'* ]]
verify_private_preview "$copied_body"
unchanged_pair=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" "$url$pair")
[[ "$unchanged_pair" == *'Synthetic paired opening.'* && "$unchanged_pair" != *'Synthetic revised paired alternative.'* ]]
saved_pair=$(post_pair "$updated_alternative_revision")
[[ "$saved_pair" == *$'\n303' ]]

previous_container=$container
"${compose[@]}" up -d --no-deps --force-recreate booksite
container=$("${compose[@]}" ps -q booksite)
[[ -n "$container" && "$container" != "$previous_container" ]]
verify_running_image "$revision" compose
verify_private_preview 'Synthetic revised current draft.'
saved_pair=$(curl --fail --silent --show-error --max-time 5 --user "owner:$token" "$url$pair")
[[ "$saved_pair" == *'Left text'*'Synthetic revised current draft.'*'Right text'*'Synthetic revised paired alternative.'* ]]
verify_public_chapter
verify_chapter_permissions
printf '%s\n' 'Booksite kept the paired draft and alternative through container replacement and retained the public chapter.'

"${compose[@]}" down >/dev/null
compose=()
container=
start "$image" "$revision"
test "$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' "$url/studio")" = 503
verify_public_chapter
printf '%s\n' 'Booksite revision, studio access, chapter persistence and backup restore verified, including the inherited edition history.'
