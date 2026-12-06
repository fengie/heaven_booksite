#!/usr/bin/env bash
set -euo pipefail

# Only the verified main release job may invoke this publisher. Never overwrite a tag or asset.
[[ "$GITHUB_REPOSITORY" == fengie/heaven_booksite && "$GITHUB_REF" == refs/heads/main && "$GITHUB_EVENT_NAME" == push ]]
[[ "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ && "$RELEASE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
output=$1
tag="v$RELEASE_VERSION"
name="HeavenBooksite-$tag-win-x64.zip"
zip="$output/$name"
sums="$output/SHA256SUMS.txt"
python3 desktop/release_package.py verify --product HeavenBooksite --version "$RELEASE_VERSION" --source "$GITHUB_SHA" --output "$output"

require_current_main() {
  [[ "$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq .object.sha)" == "$GITHUB_SHA" ]] || {
    echo "Main advanced; refusing stale publication." >&2
    exit 1
  }
}

read_release() {
  gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" --jq ".[] | select(.tag_name == \"$tag\")"
}

verify_release() {
  local release=$1 expected_draft=$2
  local zip_hash sums_hash
  zip_hash=$(sha256sum "$zip" | cut -d ' ' -f 1)
  sums_hash=$(sha256sum "$sums" | cut -d ' ' -f 1)
  jq -e --arg tag "$tag" --arg source "$GITHUB_SHA" --arg zip "$name" \
    --arg zip_digest "sha256:$zip_hash" --arg sums_digest "sha256:$sums_hash" \
    --argjson draft "$expected_draft" '
    .tag_name == $tag and .target_commitish == $source and .draft == $draft and .prerelease == true
    and (.assets | length == 2)
    and any(.assets[]; .name == $zip and .state == "uploaded" and .digest == $zip_digest)
    and any(.assets[]; .name == "SHA256SUMS.txt" and .state == "uploaded" and .digest == $sums_digest)
  ' <<<"$release" >/dev/null
}

require_current_main
existing=$(read_release)
if [[ -n "$existing" ]]; then
  # A fully published matching release is idempotent; a partial or foreign release requires review.
  verify_release "$existing" false || { echo "Existing release does not match; refusing replacement." >&2; exit 1; }
  [[ "$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$tag" --jq .object.sha)" == "$GITHUB_SHA" ]]
  echo "Existing release verified."
  exit 0
fi
refs=$(gh api "repos/$GITHUB_REPOSITORY/git/matching-refs/tags/$tag" --jq "map(select(.ref == \"refs/tags/$tag\")) | length")
[[ "$refs" == 0 ]] || { echo "Tag already exists; refusing reuse." >&2; exit 1; }
notes=$(cat <<EOF
Windows x64 portable preview.

Download $name, verify it against SHA256SUMS.txt, extract the entire archive, and run HeavenBooksite.exe. The Microsoft Edge WebView2 Runtime and an approved reachable Booksite HTTPS origin are required. No separate server or manuscript data is bundled.

Source: $GITHUB_SHA
The exact main web/image checks and packaged Windows policy self-test passed. The ZIP has GitHub build provenance; it is not an Authenticode-signed installer. Physical H2 acceptance, actual WebView2 interaction, automatic updates and installer/rollback remain tracked in #96. The build may report the previously observed WindowsBase assembly warning.

To revert a portable client, retain the previous verified archive and extract it separately. This release does not modify backend storage or enable network access.
EOF
)
gh release create "$tag" "$zip" "$sums" --repo "$GITHUB_REPOSITORY" \
  --target "$GITHUB_SHA" --title "Heaven Booksite $tag — Windows preview" \
  --notes "$notes" --draft --prerelease
verify_release "$(read_release)" true
require_current_main
gh release edit "$tag" --repo "$GITHUB_REPOSITORY" --draft=false
verify_release "$(read_release)" false
[[ "$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$tag" --jq .object.sha)" == "$GITHUB_SHA" ]]
printf 'Published verified Windows preview: https://github.com/%s/releases/tag/%s\n' "$GITHUB_REPOSITORY" "$tag"
