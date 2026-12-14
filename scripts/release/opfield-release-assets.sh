#!/usr/bin/env bash
# Prepares the draft GitHub release of an Opfield tag and uploads its assets: the build job's installers, witness
# binaries and SBOMs, and the signing job's manifests (.github/workflows/release.yml). Publishing is the workflow's
# next step.
#
# Usage: scripts/release/opfield-release-assets.sh <tag> <build-dir> <signed-dir>
# Env:   GH_TOKEN, RELEASE_PRERELEASE (true for a release candidate)
set -euo pipefail

tag=${1:?usage: opfield-release-assets.sh <tag> <build-dir> <signed-dir>}
build=${2:?usage: opfield-release-assets.sh <tag> <build-dir> <signed-dir>}
signed=${3:?usage: opfield-release-assets.sh <tag> <build-dir> <signed-dir>}
root=$(cd "$(dirname "$0")/../.." && pwd)
# shellcheck source=../legacy-compat.sh
source "${root}/scripts/legacy-compat.sh"

# The annotated tag carries the release notes.
git fetch --no-tags --depth=1 origin "+refs/tags/${tag}:refs/tags/${tag}"
git for-each-ref "refs/tags/${tag}" --format='%(contents)' | awk '/^[[:space:]]*$/ || /^(- |  )/ { print; next } { print "- " $0 }' > release-notes.md
if ! grep -q '[^[:space:]]' release-notes.md; then
  printf -- '- Maintenance release.\n' > release-notes.md
fi
if gh release view "$tag" >/dev/null 2>&1; then
  test "$(gh release view "$tag" --json isDraft --jq .isDraft)" = true
  args=(--title "Opfield ${tag}" --notes-file release-notes.md)
  if [[ "${RELEASE_PRERELEASE:-}" == "true" ]]; then
    args+=(--prerelease --latest=false)
  else
    args+=(--prerelease=false)
  fi
  gh release edit "$tag" "${args[@]}"
else
  args=(--draft --verify-tag --title "Opfield ${tag}" --notes-file release-notes.md)
  if [[ "${RELEASE_PRERELEASE:-}" == "true" ]]; then
    args+=(--prerelease --latest=false)
  fi
  gh release create "$tag" "${args[@]}"
fi

# legacy-name: LEGACY_APP_IMAGE_MANIFEST_ASSET, the same manifest under the name updaters before 2.12.6 download —
# remove after every install runs v2.12.6
assets=(
  "${root}/CONTINUITY-GRANT.md"
  "${signed}/opfield-image.update.json"
  "${signed}/${LEGACY_APP_IMAGE_MANIFEST_ASSET}"
  "${signed}/opfield-node-installers.sha256.update.json"
  "${build}/installers"/*
  "${build}/witness-artifacts"/*
  "${signed}/witness-artifacts"/*
)
if [[ -f "${signed}/license-endpoints.json" ]]; then
  assets+=("${signed}/license-endpoints.json")
fi
if [[ -d "${build}/sboms" ]]; then
  assets+=("${build}/sboms"/*.spdx.json)
fi
gh release upload "$tag" "${assets[@]}" --clobber
uploaded=$(gh release view "$tag" --json assets --jq '.assets[].name')
for asset in "${assets[@]}"; do
  grep -Fxq "$(basename "$asset")" <<<"$uploaded" || {
    echo "GitHub Release ${tag} is missing expected asset $(basename "$asset")" >&2
    exit 1
  }
done
