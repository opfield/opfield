#!/usr/bin/env bash
# Builds one downloadable PostgreSQL extension bundle (packages/daemons/postgres-image/bundle) for one PostgreSQL major.
# The base is the official image of the oldest catalog version of that major
# (packages/daemons/docker/internal/pgext/catalog/versions.json); every catalog version of a major shares its Debian release.
#   scripts/build-postgres-bundle.sh --resolve <id> <major>
#       prints "<base> <debian> <package version> <bundle version>": the newest version of the bundle's first package
#       PGDG serves that installs on the base without replacing its PostgreSQL server and loads into it (see resolve)
#   scripts/build-postgres-bundle.sh <id> <major> [tag]
#       local bundle for this machine's platform at the resolved version, loaded into Docker
#   scripts/build-postgres-bundle.sh --push <tag> <id> <major> <package version>
#       multi-arch bundle pushed as <tag> (CI), its packages pinned to <package version>
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
context="$repo/packages/daemons/postgres-image/bundle"
versions="$repo/packages/daemons/docker/internal/pgext/catalog/versions.json"
list="$context/bundles.list"

base_of() {
  jq -er --arg m "$1" '[.versions[] | select(.major == $m)] | sort_by(.version | split(".") | map(tonumber)) | first | .base' "$versions" || {
    echo "PostgreSQL $1 is not in $versions" >&2
    exit 1
  }
}
debian_of() {
  jq -er --arg m "$1" '[.versions[] | select(.major == $m) | .debian] | unique | if length == 1 then .[0] else error("several Debian releases") end' "$versions"
}
field() { # field <id> <column 2=requires 3..=packages>
  awk -v id="$1" -v col="$2" '$1 == id { if (col == 3) { out = $3; for (i = 4; i <= NF; i++) out = out " " $i; print out } else print $col; found = 1 } END { exit !found }' "$list" || {
    echo "bundle $1 is not in $list" >&2
    exit 1
  }
}
requires_of() { local r; r="$(field "$1" 2)"; [[ "$r" == "-" ]] || echo "$r"; }
requires_packages() {
  local id out=""
  for id in $(requires_of "$1"); do
    out="$out $(requires_packages "$id") $(field "$id" 3)"
  done
  echo "$out" | xargs
}
# The newest version of the bundle's first package that installs on the base with the packages of the bundles it
# requires while the base's PostgreSQL server stays as it is, and whose libraries load into that server
# (postgres-bundle-load-check.sh). A PGDG build made against a newer minor either depends on it ("postgresql-14 (>> 14.25)": it would
# replace the image's server) or references symbols older minors lack: such a bundle would not load on the older
# catalog versions of the major.
resolve_script='
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
read -r -a packages <<< "$PACKAGES"
read -r -a requires <<< "$REQUIRES"
apt-mark hold "postgresql-$MAJOR" "postgresql-client-$MAJOR" >/dev/null
server="postgresql-$MAJOR $(dpkg-query -W -f "\${Version}" "postgresql-$MAJOR")"
apt-get update -qq >/dev/null
if ((${#requires[@]})); then apt-get install -y -qq --no-install-recommends "${requires[@]}" >/dev/null; fi
for version in $(apt-cache madison "${packages[0]}" | awk "{ print \$3 }"); do
  pinned=()
  for package in "${packages[@]}"; do pinned+=("$package=$version"); done
  if ! out="$(apt-get install -y -qq --no-install-recommends --allow-downgrades "${pinned[@]}" 2>&1)"; then
    echo "skipping ${packages[0]} $version: it does not install on $server" >&2
    tail -n 3 <<< "$out" | sed "s/^/  /" >&2
    continue
  fi
  mapfile -t libraries < <(dpkg -L "${packages[@]}" | grep -E "^/usr/lib/postgresql/$MAJOR/lib/[^/]+\.so\$" || true)
  if bash /load-check.sh "$MAJOR" "${libraries[@]}"; then
    echo "$version"
    exit 0
  fi
  echo "skipping ${packages[0]} $version: it does not load into $server" >&2
done
echo "PGDG has no ${packages[0]} that installs on and loads into $server" >&2
exit 1
'
resolve() { # resolve <id> <major>: prints the package version
  local network=()
  if [[ -n "${DOCKER_BUILD_NETWORK:-}" ]]; then network=(--network "$DOCKER_BUILD_NETWORK"); fi
  docker run --rm ${network[@]+"${network[@]}"} --entrypoint bash \
    -v "$repo/scripts/postgres-bundle-load-check.sh:/load-check.sh:ro" \
    -e MAJOR="$2" \
    -e PACKAGES="$(field "$1" 3 | sed "s/{major}/$2/g")" \
    -e REQUIRES="$(requires_packages "$1" | sed "s/{major}/$2/g")" \
    "$(base_of "$2")" -c "$resolve_script"
}
# make-bundle.sh pins the first package to <package version>; the others are built from the same source package and
# pinned here to the same version, so the extension's SQL scripts match its library.
build_args() { # build_args <id> <major> <package version>
  args=(
    --build-arg "BASE=$(base_of "$2")"
    --build-arg "BUNDLE_ID=$1"
    --build-arg "BUNDLE_PACKAGES=$(field "$1" 3 | awk -v version="$3" '{ out = $1; for (i = 2; i <= NF; i++) out = out " " $i "=" version; print out }')"
    --build-arg "BUNDLE_PACKAGE_VERSION=$3"
    --build-arg "BUNDLE_REQUIRES=$(requires_of "$1" | xargs)"
    --build-arg "BUNDLE_REQUIRES_PACKAGES=$(requires_packages "$1")"
  )
}

case "${1:-}" in
  --resolve)
    id="${2:?usage: $0 --resolve <id> <major>}"
    major="${3:?usage: $0 --resolve <id> <major>}"
    package_version="$(resolve "$id" "$major")"
    echo "$(base_of "$major") $(debian_of "$major") $package_version $(echo "$package_version" | sed -E 's/^[0-9]+://; s/[-+~].*$//')"
    ;;
  --push)
    tag="${2:?usage: $0 --push <tag> <id> <major> <package version>}"
    build_args "${3:?}" "${4:?}" "${5:?}"
    exec docker buildx build \
      --platform linux/amd64,linux/arm64 \
      "${args[@]}" \
      --tag "$tag" \
      --label "org.opencontainers.image.source=https://github.com/${GITHUB_REPOSITORY:-opfield/opfield}" \
      --provenance=false \
      --sbom=false \
      --push "$context"
    ;;
  *)
    id="${1:?usage: $0 <id> <major> [tag]}"
    major="${2:?usage: $0 <id> <major> [tag]}"
    build_args "$id" "$major" "$(resolve "$id" "$major")"
    # DOCKER_BUILD_NETWORK=host for a Docker engine without a bridge network (the build fetches from PGDG).
    if [[ -n "${DOCKER_BUILD_NETWORK:-}" ]]; then args+=(--network "$DOCKER_BUILD_NETWORK"); fi
    exec docker buildx build --load "${args[@]}" --tag "${3:-opfield-postgres-ext-$id:pg$major-local}" "$context"
    ;;
esac
