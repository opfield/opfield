#!/usr/bin/env bash
# Builds and publishes a component release (relay, nginx, docker, monitoring, watchdog tags) for the Release workflow,
# in two phases around the signing job, which runs scripts/release/sign-release.sh from the default branch:
#
#   scripts/github-release.sh build <build-dir>                  binaries, checksums, SBOMs and, for relay, the images
#                                                                 pushed under the tag and their digests; no key
#   scripts/github-release.sh publish <build-dir> <signed-dir>   the GitHub release with the signed manifests, and the
#                                                                 version and latest tags of the relay images
#
# A release already published is not built again: build leaves <build-dir>/published and publish only checks its
# assets. Opfield tags are released by the opfield jobs of the workflow itself.

set -euo pipefail

phase=${1:?usage: github-release.sh build <build-dir> | publish <build-dir> <signed-dir>}
build_dir=${2:?usage: github-release.sh build <build-dir> | publish <build-dir> <signed-dir>}
signed_dir=
if [[ "$phase" == "publish" ]]; then
  signed_dir=${3:?usage: github-release.sh publish <build-dir> <signed-dir>}
elif [[ "$phase" != "build" ]]; then
  printf 'Unknown phase %s\n' "$phase" >&2
  exit 2
fi

tag=${GITHUB_REF_NAME:?GITHUB_REF_NAME is required}
repository=${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}
# Image repository and the repository signed manifests name (installs pull it): see
# scripts/release/image-repositories.sh.
# shellcheck source=release/image-repositories.sh
source scripts/release/image-repositories.sh
# shellcheck source=legacy-compat.sh
source scripts/legacy-compat.sh
opfield_image="$OPFIELD_IMAGE"
source_url="https://github.com/${repository}"

release_notes_file=release-notes.md
release_already_published=0

source scripts/release-tag.sh
classify_release_tag "$tag"
if [[ "$RELEASE_KIND" != "component" ]]; then
  printf 'Tag %s is not a component release tag\n' "$tag" >&2
  exit 1
fi
mkdir -p "$build_dir"
build_dir=$(cd "$build_dir" && pwd)

# Release notes: the tag message, one "- " line per change, and a link to the Opfield release the component ships
# with, so every release on GitHub reads the same way.
write_release_notes() {
  local fallback=$1 app_tag
  git for-each-ref "refs/tags/${tag}" --format='%(contents)' | awk '/^[[:space:]]*$/ || /^(- |  )/ { print; next } { print "- " $0 }' > "$release_notes_file"
  if ! grep -q '[^[:space:]]' "$release_notes_file"; then
    printf -- '- %s\n' "$fallback" > "$release_notes_file"
  fi
  app_tag=${tag%-*}
  printf '\nPart of [Opfield %s](https://github.com/opfield/opfield/releases/tag/%s).\n' "$app_tag" "$app_tag" >> "$release_notes_file"
}

# True when the tag's release is already published (not a draft).
release_published() {
  gh release view "$tag" >/dev/null 2>&1 && [[ "$(gh release view "$tag" --json isDraft --jq .isDraft)" != "true" ]]
}

prepare_release() {
  local title=$1 fallback=$2
  local release_args=(--title "$title" --notes-file "$release_notes_file")
  release_already_published=0
  write_release_notes "$fallback"
  if [[ "$RELEASE_PRERELEASE" == "true" ]]; then
    release_args+=(--prerelease --latest=false)
  else
    release_args+=(--prerelease=false --latest=false)
  fi
  if gh release view "$tag" >/dev/null 2>&1; then
    if release_published; then
      release_already_published=1
      return
    fi
    gh release edit "$tag" "${release_args[@]}"
    return
  fi
  gh release create "$tag" --draft --verify-tag "${release_args[@]}"
}

verify_release_assets() {
  local asset expected actual_assets
  actual_assets=$(gh release view "$tag" --json assets --jq '.assets[].name')
  for asset in "$@"; do
    expected=$(basename "$asset")
    if ! grep -Fxq "$expected" <<<"$actual_assets"; then
      printf 'GitHub Release %s is missing expected asset %s\n' "$tag" "$expected" >&2
      exit 1
    fi
  done
}

complete_release() {
  if [[ "$release_already_published" -eq 1 ]]; then
    verify_release_assets "$@"
    printf 'GitHub Release %s is already complete\n' "$tag"
    return
  fi
  if (($# > 0)); then
    gh release upload "$tag" "$@" --clobber
  fi
  verify_release_assets "$@"
  # Only a stable Opfield release is the repository's Latest; components never are.
  gh release edit "$tag" --draft=false --latest=false
}

docker_login() {
  test -n "${GH_TOKEN:-}" || { printf 'GH_TOKEN is required\n' >&2; exit 1; }
  # GHCR_PUSH_TOKEN (secret): a token that can write packages in the image repository's organization, needed while
  # the repository lives in another organization than opfield_image.
  printf '%s' "${GHCR_PUSH_TOKEN:-$GH_TOKEN}" | docker login ghcr.io --username "$GITHUB_ACTOR" --password-stdin
}

# Keyless image signatures and SBOMs (scripts/release/supply-chain.sh, docs/verify-releases.md), on when the
# repository variable SIGN_IMAGES is true. The workflow installs cosign and syft first.
signing_enabled() {
  [[ "${SIGN_IMAGES:-}" == "true" ]]
}

# binary_sboms <binary>...: writes <binary>.spdx.json next to each release binary.
binary_sboms() {
  local binary
  for binary in "$@"; do
    scripts/release/supply-chain.sh sbom-file "$binary" "${binary}.spdx.json"
  done
}

push_image_with_digest() {
  local image_ref=$1 digest_file=$2 label=$3
  sh scripts/push-image-with-digest.sh "$image_ref" "$digest_file" "$label"
}

# Points <repository>:<tag> at the digest the release signed, without rebuilding.
tag_image() {
  local repository=$1 digest=$2 image_tag=$3
  skopeo copy --all --preserve-digests "docker://${repository}@${digest}" "docker://${repository}:${image_tag}"
}

# component_binary: the release binary of the tag's component.
component_binary() {
  case "$RELEASE_COMPONENT" in
    relay) echo relay-supervisor ;;
    nginx) echo nginx-daemon ;;
    docker) echo docker-daemon ;;
    monitoring) echo monitoring-daemon ;;
    watchdog) echo lease-watchdog ;;
  esac
}

component_label() {
  case "$RELEASE_COMPONENT" in
    relay) echo 'Opfield Relay' ;;
    nginx) echo 'Opfield Nginx Daemon' ;;
    docker) echo 'Opfield Docker Daemon' ;;
    monitoring) echo 'Opfield Monitoring Daemon' ;;
    # The lease watchdog is released independently of docker-daemon (A12.5).
    watchdog) echo 'Opfield Lease Watchdog' ;;
  esac
}

# build_binaries <daemon-dir> <daemon-name> <ldflags-version-package>
build_binaries() {
  local daemon_dir=$1 daemon_name=$2 ldflags_version_pkg=$3
  local arch

  ./scripts/sync-update-trust-anchor.sh
  (
    cd "packages/daemons/${daemon_dir}"
    for arch in amd64 arm64; do
      CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build \
        -ldflags "-s -w -X ${ldflags_version_pkg}.Version=${RELEASE_VERSION}" \
        -o "${build_dir}/${daemon_name}-linux-${arch}" \
        "./cmd/${daemon_name}"
    done
  )
  if [[ "$daemon_name" == "relay-supervisor" ]]; then
    for arch in amd64 arm64; do
      (
        cd packages/relay
        CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build \
          -ldflags "-s -w -X main.buildVersion=${RELEASE_VERSION}" \
          -o "${build_dir}/relay-worker-linux-${arch}" \
          ./cmd/opfield-relay
      )
    done
  fi

  (
    cd "$build_dir"
    : > checksums.txt
    for arch in amd64 arm64; do
      sha256sum "${daemon_name}-linux-${arch}" >> checksums.txt
    done
    if [[ "$daemon_name" == "relay-supervisor" ]]; then
      for arch in amd64 arm64; do
        sha256sum "relay-worker-linux-${arch}" >> checksums.txt
      done
    fi
  )
  if signing_enabled; then
    for arch in amd64 arm64; do
      binary_sboms "${build_dir}/${daemon_name}-linux-${arch}"
      if [[ "$daemon_name" == "relay-supervisor" ]]; then
        binary_sboms "${build_dir}/relay-worker-linux-${arch}"
      fi
    done
  fi
}

build_relay_images() {
  local relay_image="${opfield_image}/relay"
  local secure_link_image="${opfield_image}/secure-link-connector"
  local relay_digest secure_link_digest

  docker_login
  ./scripts/sync-update-trust-anchor.sh
  docker build \
    --file packages/relay/Dockerfile \
    --build-arg "RELAY_BUILD_VERSION=${RELEASE_VERSION}" \
    --tag "${relay_image}:${tag}" \
    --label "org.opencontainers.image.source=${source_url}" \
    .
  push_image_with_digest "${relay_image}:${tag}" "${build_dir}/relay-image.digest" "relay image"

  docker build \
    --file packages/daemons/secure-link-connector/Dockerfile \
    --build-arg "LEGACY_ANCHOR_LABEL=${LEGACY_SECURE_LINK_ANCHOR_LABEL}" \
    --tag "${secure_link_image}:${tag}" \
    --label "org.opencontainers.image.source=${source_url}" \
    packages/daemons
  push_image_with_digest "${secure_link_image}:${tag}" "${build_dir}/secure-link-connector.digest" "secure-link connector image"
  cp config/relay/min-opfield-version "${build_dir}/min-opfield-version"

  if signing_enabled; then
    relay_digest=$(<"${build_dir}/relay-image.digest")
    secure_link_digest=$(<"${build_dir}/secure-link-connector.digest")
    scripts/release/supply-chain.sh sign "${relay_image}@${relay_digest}" \
      --sbom "${build_dir}/relay-${tag}.spdx.json"
    scripts/release/supply-chain.sh sign "${secure_link_image}@${secure_link_digest}" \
      --sbom "${build_dir}/secure-link-connector-${tag}.spdx.json"
  fi
}

build_component() {
  if release_published; then
    printf 'GitHub Release %s is already published; nothing to build\n' "$tag"
    : > "${build_dir}/published"
    return
  fi
  case "$RELEASE_COMPONENT" in
    relay)
      build_relay_images
      build_binaries relay relay-supervisor main
      ;;
    nginx) build_binaries nginx nginx-daemon github.com/opfield/opfield/nginx-daemon/internal/daemon ;;
    docker) build_binaries docker docker-daemon main ;;
    monitoring) build_binaries monitoring monitoring-daemon main ;;
    watchdog) build_binaries lease-watchdog lease-watchdog main ;;
  esac
}

publish_component() {
  local binary arch
  local assets=("${build_dir}/checksums.txt")
  local binaries=("$(component_binary)")
  if [[ "$RELEASE_COMPONENT" == "relay" ]]; then
    binaries+=(relay-worker)
    assets=("${signed_dir}/relay-image.update.json" "${assets[@]}")
  fi
  for arch in amd64 arm64; do
    for binary in "${binaries[@]}"; do
      assets+=("${build_dir}/${binary}-linux-${arch}" "${signed_dir}/${binary}-linux-${arch}.update.json")
      if signing_enabled; then
        assets+=("${build_dir}/${binary}-linux-${arch}.spdx.json")
      fi
    done
  done
  if [[ "$RELEASE_COMPONENT" == "relay" ]] && signing_enabled; then
    # A multi-platform image writes one SBOM per platform (<name>-<tag>-<os>-<arch>.spdx.json).
    assets+=("${build_dir}/relay-${tag}"*.spdx.json "${build_dir}/secure-link-connector-${tag}"*.spdx.json)
  fi

  prepare_release "$(component_label) ${RELEASE_VERSION}" "Released with Opfield ${RELEASE_VERSION}."
  if [[ "$release_already_published" -eq 1 ]]; then
    complete_release "${assets[@]}"
    return
  fi
  if [[ "$RELEASE_COMPONENT" == "relay" ]]; then
    local relay_digest
    relay_digest=$(<"${build_dir}/relay-image.digest")
    docker_login
    tag_image "${opfield_image}/relay" "$relay_digest" "$RELEASE_VERSION"
    if [[ "$RELEASE_PRERELEASE" != "true" ]]; then
      tag_image "${opfield_image}/relay" "$relay_digest" latest
    fi
  fi
  complete_release "${assets[@]}"
}

if [[ "$phase" == "build" ]]; then
  build_component
else
  publish_component
fi
