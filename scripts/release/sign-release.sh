#!/usr/bin/env bash
# Signs the update manifests of a release from what its build job produced. The Release workflow runs it from a
# checkout of the default branch in the only job that holds the update signing key, so no script of the tagged tree
# runs next to the key: the inputs are files, checked here before anything is signed, and every binary is hashed here.
#
# Usage: scripts/release/sign-release.sh <tag> <build-dir> <out-dir>
# Env:   UPDATE_SIGNING_PRIVATE_KEY_PEM_B64, GIT_COMMIT_SHA (the tagged commit), GIT_PIPELINE_ID (the release run),
#        OPFIELD_IMAGE and OPFIELD_SIGNED_IMAGE (scripts/release/image-repositories.sh)
#
# <build-dir> of an Opfield tag: opfield-image.digest and witness-artifacts/<component>-<version>-linux-<arch>.
# <build-dir> of a component tag: <daemon>-linux-<amd64|arm64>; for relay also relay-worker-linux-<arch>,
# relay-image.digest, secure-link-connector.digest and min-opfield-version.
# <out-dir> receives the signed manifests under the names the release publishes.
set -euo pipefail

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

tag=${1:?usage: sign-release.sh <tag> <build-dir> <out-dir>}
build_dir=${2:?usage: sign-release.sh <tag> <build-dir> <out-dir>}
out_dir=${3:?usage: sign-release.sh <tag> <build-dir> <out-dir>}
commit_sha=${GIT_COMMIT_SHA:?GIT_COMMIT_SHA is required}
run_id=${GIT_PIPELINE_ID:?GIT_PIPELINE_ID is required}
root=$(cd "$(dirname "$0")/../.." && pwd)
# shellcheck source=../release-tag.sh
source "${root}/scripts/release-tag.sh"
# shellcheck source=image-repositories.sh
source "${root}/scripts/release/image-repositories.sh"
# shellcheck source=manifest-download-base.sh
source "${root}/scripts/release/manifest-download-base.sh"
# shellcheck source=../legacy-compat.sh
source "${root}/scripts/legacy-compat.sh"

classify_release_tag "$tag"
[[ "$commit_sha" =~ ^[0-9a-f]{40}$ ]] || die "GIT_COMMIT_SHA is not a commit: ${commit_sha}"
[[ "$run_id" =~ ^[0-9]+$ ]] || die "GIT_PIPELINE_ID is not a run id: ${run_id}"
test -n "${UPDATE_SIGNING_PRIVATE_KEY_PEM_B64:-}" || die 'UPDATE_SIGNING_PRIVATE_KEY_PEM_B64 is required'
build_dir=$(cd "$build_dir" && pwd)
mkdir -p "$out_dir"
out_dir=$(cd "$out_dir" && pwd)

# The signing tool of this checkout, built once.
"${root}/scripts/sync-update-trust-anchor.sh"
tool_dir=$(mktemp -d)
trap 'rm -rf "$tool_dir"' EXIT
(cd "${root}/packages/daemons" && go build -o "${tool_dir}/update-trust" ./shared/cmd/update-trust)
update_trust() {
  "${tool_dir}/update-trust" sign "$@"
}

# digest_of <file>: the image digest a build-dir file holds.
digest_of() {
  local value
  [[ -f "${build_dir}/$1" && ! -L "${build_dir}/$1" ]] || die "The build left no $1"
  value=$(<"${build_dir}/$1")
  [[ "$value" =~ ^sha256:[0-9a-f]{64}$ ]] || die "$1 does not hold an image digest"
  printf '%s' "$value"
}

# binary_sha <file> <arch>: the SHA-256 of a release binary, which must be a Linux ELF executable of that architecture
# (e_machine EM_X86_64 62, EM_AARCH64 183).
binary_sha() {
  local file=$1 arch=$2 machine
  [[ -f "$file" && ! -L "$file" ]] || die "The build left no $(basename "$file")"
  [[ "$(head -c 4 "$file" | od -An -tx1 | tr -d ' \n')" == 7f454c46 ]] || die "$(basename "$file") is not an ELF file"
  machine=$(od -An -tu2 -j18 -N2 --endian=little "$file" | tr -d ' \n')
  case "${arch}:${machine}" in
    amd64:62 | arm64:183) ;;
    *) die "$(basename "$file") is not a linux/${arch} executable (machine ${machine})" ;;
  esac
  sha256sum "$file" | cut -d' ' -f1
}

sign_opfield() {
  local digest path artifact component version arch sha count=0
  digest=$(digest_of opfield-image.digest)
  update_trust \
    --kind opfield-image \
    --version "$tag" \
    --tag "$tag" \
    --image "$OPFIELD_SIGNED_IMAGE" \
    --digest "$digest" \
    --git-commit-sha "$commit_sha" \
    --git-pipeline-id "$run_id" \
    --out "${out_dir}/opfield-image.update.json"
  # legacy-name: the same manifest under the name updaters before 2.12.6 download — remove after every install runs
  # v2.12.6
  cp "${out_dir}/opfield-image.update.json" "${out_dir}/${LEGACY_APP_IMAGE_MANIFEST_ASSET}"

  # Setup commands check sibling installers against this list and the list against its signed manifest.
  local list="${build_dir}/installers/opfield-node-installers.sha256"
  [[ -f "$list" && ! -L "$list" ]] || die 'The build left no opfield-node-installers.sha256'
  update_trust \
    --kind node-installers \
    --version "$tag" \
    --tag "$tag" \
    --artifact-name opfield-node-installers.sha256 \
    --sha256 "$(sha256sum "$list" | cut -d' ' -f1)" \
    --git-commit-sha "$commit_sha" \
    --git-pipeline-id "$run_id" \
    --out "${out_dir}/opfield-node-installers.sha256.update.json"

  # Witness binaries (scripts/release/witness-artifacts.sh): the update Worker serves them at
  # <base>/<component>/<tag>/<artifact>.
  mkdir -p "${out_dir}/witness-artifacts"
  for path in "${build_dir}/witness-artifacts"/*; do
    [[ -e "$path" ]] || continue
    artifact=$(basename "$path")
    [[ "$artifact" =~ ^([a-z0-9-]+)-([0-9.]+)-linux-(amd64|arm64)$ ]] || die "Unexpected witness artifact ${artifact}"
    component=${BASH_REMATCH[1]}
    version=${BASH_REMATCH[2]}
    arch=${BASH_REMATCH[3]}
    sha=$(binary_sha "$path" "$arch")
    update_trust \
      --kind witness-binary \
      --component "$component" \
      --version "$version" \
      --arch "$arch" \
      --artifact-name "$artifact" \
      --download-url "${MANIFEST_DOWNLOAD_BASE_URL}/${component}/${tag}/${artifact}" \
      --sha256 "$sha" \
      --git-commit-sha "$commit_sha" \
      --out "${out_dir}/witness-artifacts/${artifact}.update.json"
    count=$((count + 1))
  done
  ((count > 0)) || die 'The build left no witness artifacts'
}

# sign_binaries <binary> <daemon-type> <download-dir>
sign_binaries() {
  local binary=$1 daemon_type=$2 download_dir=$3 arch artifact sha
  for arch in amd64 arm64; do
    artifact="${binary}-linux-${arch}"
    sha=$(binary_sha "${build_dir}/${artifact}" "$arch")
    update_trust \
      --kind daemon-binary \
      --version "$RELEASE_VERSION" \
      --tag "$tag" \
      --daemon-type "$daemon_type" \
      --arch "$arch" \
      --artifact-name "$artifact" \
      --download-url "${MANIFEST_DOWNLOAD_BASE_URL}/${download_dir}/${tag}/${artifact}" \
      --sha256 "$sha" \
      --git-commit-sha "$commit_sha" \
      --git-pipeline-id "$run_id" \
      --out "${out_dir}/${artifact}.update.json"
  done
}

sign_relay() {
  local relay_digest secure_link_digest min_opfield_version
  relay_digest=$(digest_of relay-image.digest)
  secure_link_digest=$(digest_of secure-link-connector.digest)
  [[ -f "${build_dir}/min-opfield-version" ]] || die 'The build left no min-opfield-version'
  min_opfield_version=$(<"${build_dir}/min-opfield-version")
  [[ "$min_opfield_version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]] ||
    die "min-opfield-version is not an Opfield version: ${min_opfield_version}"
  update_trust \
    --kind relay-image \
    --version "$RELEASE_VERSION" \
    --tag "$tag" \
    --image "${OPFIELD_SIGNED_IMAGE}/relay" \
    --digest "$relay_digest" \
    --relay-protocol-major 1 \
    --min-opfield-version "$min_opfield_version" \
    --secure-link-connector-image "${OPFIELD_SIGNED_IMAGE}/secure-link-connector@${secure_link_digest}" \
    --git-commit-sha "$commit_sha" \
    --git-pipeline-id "$run_id" \
    --out "${out_dir}/relay-image.update.json"
  sign_binaries relay-supervisor relay relay-supervisor
  sign_binaries relay-worker relay-worker relay-supervisor
}

if [[ "$RELEASE_KIND" == "opfield" ]]; then
  sign_opfield
else
  case "$RELEASE_COMPONENT" in
    relay) sign_relay ;;
    nginx) sign_binaries nginx-daemon nginx nginx-daemon ;;
    docker) sign_binaries docker-daemon docker docker-daemon ;;
    monitoring) sign_binaries monitoring-daemon monitoring monitoring-daemon ;;
    watchdog) sign_binaries lease-watchdog watchdog lease-watchdog ;;
    *) die "Tag ${tag} is not a supported Opfield release tag" ;;
  esac
fi
printf 'Signed the manifests of %s for commit %s into %s\n' "$tag" "$commit_sha" "$out_dir"
