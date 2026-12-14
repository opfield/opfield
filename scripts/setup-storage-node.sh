#!/usr/bin/env bash
set -euo pipefail

# legacy-compat: scripts/stage-installers.sh puts scripts/legacy-compat.sh in place of this line.
# shellcheck source=legacy-compat.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/legacy-compat.sh"

# Reuse the database node's verified storage preflight and Docker installer,
# including when this entry point is downloaded and piped directly to bash.
export OPFIELD_DOCKER_MODE=storage
# legacy-name: pre-2.12.1 names of the variables for a setup-database-node.sh of a release before 2.12.1 (a pinned
# OPFIELD_SETUP_VERSION) — remove once the installers no longer install such a release
export "${LEGACY_ENV_PREFIX}DOCKER_MODE=storage"
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd)"
if [[ -f "$script_dir/setup-database-node.sh" ]]; then
    exec bash "$script_dir/setup-database-node.sh" "$@"
fi

command -v curl >/dev/null || { echo 'curl is required to fetch the node installer.' >&2; exit 1; }
# ── Signed installer list ───────────────────────────────────────────
# Sibling installers are checked against the release's installer list (opfield-node-installers.sha256), and the list
# against its signed release manifest (opfield-node-installers.sha256.update.json, next to it in the release) before
# either is used: openssl checks the manifest's Ed25519 signature with the update signing keys below, the manifest
# must name the list (and a pinned release, that release), and the list must have the SHA-256 it names. A mirror set
# with OPFIELD_RELEASE_DOWNLOAD_BASE serves both files copied unchanged from the release. The key slots are the ones
# setup-node.sh carries (docs/operations.md describes a key rotation).
UPDATE_TRUST_PRIMARY='MCowBQYDK2VwAyEAxLXGD8vCYQCYboK301miZXyAaoOLc43zFVnMlH3FeWg='
UPDATE_TRUST_SECONDARY='MCowBQYDK2VwAyEASpEjRes04CdMD5p4zvIkbSC5HRZnqSZRG9DgJo/3oK4='
UPDATE_TRUST_REVOKED='' # key ids, separated by spaces
# A development build without signed manifests installs only from an artifact server on this host, when the operator
# allows it.
ALLOW_UNSIGNED_ARTIFACTS="${OPFIELD_ALLOW_UNSIGNED_ARTIFACTS:-0}"
ARTIFACT_OPENSSL='' # the openssl that verifies signatures, set by artifact_choose_openssl
LOG_FILE=/dev/null

artifact_json_field() {
    tr -d '\n\r' <"$1" | sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"\{0,1\}\([^",}]*\)"\{0,1\}[[:space:]]*[,}].*/\1/p'
}

artifact_base64url_decode() {
    local value="$1" remainder
    [[ "$value" =~ ^[A-Za-z0-9_-]+$ ]] || return 1
    value="${value//-/+}"
    value="${value//_/\/}"
    remainder=$(( ${#value} % 4 ))
    [[ "$remainder" -eq 0 ]] || value="${value}$(printf '=%.0s' $(seq 1 $((4 - remainder))))"
    printf '%s' "$value" | "${ARTIFACT_OPENSSL:-openssl}" base64 -d -A
}

artifact_signed_by_trusted_key() {
    local payload="$1" signature="$2" work="$3" slot id
    for slot in "$UPDATE_TRUST_PRIMARY" "$UPDATE_TRUST_SECONDARY"; do
        [[ -n "$slot" ]] || continue
        id=$(printf '%s' "$slot" | "${ARTIFACT_OPENSSL:-openssl}" base64 -d -A | sha256sum | awk '{print $1}')
        [[ " ${UPDATE_TRUST_REVOKED} " == *" ${id} "* ]] && continue
        printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' "$slot" >"${work}/key.pem"
        if "${ARTIFACT_OPENSSL:-openssl}" pkeyutl -verify -pubin -inkey "${work}/key.pem" -rawin -in "$payload" -sigfile "$signature" >>"$LOG_FILE" 2>&1; then
            return 0
        fi
    done
    return 1
}

artifact_base_is_loopback() {
    local rest="${1#*://}" host
    rest="${rest%%/*}"
    rest="${rest##*@}"
    if [[ "$rest" == \[* ]]; then
        host="${rest#\[}"
        host="${host%%]*}"
    else
        host="${rest%%:*}"
    fi
    host=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
    [[ "$host" == "localhost" || "$host" == "::1" || "$host" =~ ^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]]
}

# Installs openssl when the host has none, with the package managers setup-node.sh installs it with.
artifact_install_openssl() {
    command -v openssl >/dev/null 2>&1 && return 0
    echo "Installing openssl to verify the signed release..." >&2
    if command -v apt-get >/dev/null 2>&1; then
        { apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y openssl; } >>"$LOG_FILE" 2>&1 || true
    elif command -v dnf >/dev/null 2>&1; then
        dnf install -y openssl >>"$LOG_FILE" 2>&1 || true
    elif command -v yum >/dev/null 2>&1; then
        yum install -y openssl >>"$LOG_FILE" 2>&1 || true
    elif command -v apk >/dev/null 2>&1; then
        apk add --no-cache openssl >>"$LOG_FILE" 2>&1 || true
    elif command -v zypper >/dev/null 2>&1; then
        zypper --non-interactive install openssl >>"$LOG_FILE" 2>&1 || true
    fi
    hash -r
}

# The openssl that verifies release manifests, chosen once: pkeyutl -rawin (a raw Ed25519 signature) came with OpenSSL
# 3.0, and OpenSSL 1.1.1 cannot verify them. RHEL 8, AlmaLinux 8 and Rocky Linux 8 keep OpenSSL 1.1.1 as openssl and
# install OpenSSL 3 next to it as openssl3 (the EPEL package openssl3). Sets ARTIFACT_OPENSSL to openssl when it
# verifies, otherwise to openssl3 when that does; fails when neither does.
artifact_choose_openssl() {
    local candidate
    [[ -n "${ARTIFACT_OPENSSL:-}" ]] && return 0
    for candidate in openssl openssl3; do
        command -v "$candidate" >/dev/null 2>&1 || continue
        if [[ "$("$candidate" pkeyutl -help 2>&1 || true)" == *-rawin* ]]; then
            ARTIFACT_OPENSSL="$candidate"
            return 0
        fi
    done
    return 1
}

# verify_installer_list <list file> <release download URL> <release tag or latest>: succeeds when the list is the one
# the release's signed manifest names; otherwise says why on stderr and fails.
verify_installer_list() {
    local list="$1" release_url="$2" version="$3" work field expected actual
    if [[ "$ALLOW_UNSIGNED_ARTIFACTS" == "1" ]] && ! artifact_base_is_loopback "$release_url"; then
        echo "OPFIELD_ALLOW_UNSIGNED_ARTIFACTS=1 installs only from an artifact server on this host (localhost, 127.0.0.1 or ::1), not from ${release_url}; nothing was installed. Unset it to install the signed release." >&2
        return 1
    fi
    artifact_install_openssl
    if ! artifact_choose_openssl; then
        if [[ "$ALLOW_UNSIGNED_ARTIFACTS" == "1" ]]; then
            echo "This host's openssl cannot verify signed release manifests; OPFIELD_ALLOW_UNSIGNED_ARTIFACTS=1 uses the installer list from this host as it is." >&2
            return 0
        fi
        echo "OpenSSL 3 or later is required to verify the signed release; this host has $(openssl version 2>/dev/null || echo 'no openssl'). Install OpenSSL 3 (on RHEL 8, AlmaLinux 8 and Rocky Linux 8, the EPEL package openssl3) and run the installer again." >&2
        return 1
    fi
    work=$(mktemp -d) || return 1
    if ! curl -fsSL "${release_url}/opfield-node-installers.sha256.update.json" -o "${work}/manifest.json" 2>/dev/null; then
        rm -rf "$work"
        if [[ "$ALLOW_UNSIGNED_ARTIFACTS" == "1" ]]; then
            echo "The installer list has no signed release manifest; OPFIELD_ALLOW_UNSIGNED_ARTIFACTS=1 uses it from this host as it is." >&2
            return 0
        fi
        echo "Could not download the signed installer list ${release_url}/opfield-node-installers.sha256.update.json; nothing was installed. (A mirror must serve it next to opfield-node-installers.sha256, copied from the release.)" >&2
        return 1
    fi
    if [[ "$(artifact_json_field "${work}/manifest.json" schemaVersion)" != "1" ||
        "$(artifact_json_field "${work}/manifest.json" keyId)" != "$LEGACY_UPDATE_KEY_ID" ]] ||
        ! artifact_base64url_decode "$(artifact_json_field "${work}/manifest.json" payload)" >"${work}/payload" ||
        ! artifact_base64url_decode "$(artifact_json_field "${work}/manifest.json" signature)" >"${work}/signature" ||
        ! artifact_signed_by_trusted_key "${work}/payload" "${work}/signature" "$work"; then
        rm -rf "$work"
        echo "The installer list of ${release_url} is not signed by a trusted Opfield key; nothing was installed." >&2
        return 1
    fi
    for field in "kind=node-installers" "artifactName=opfield-node-installers.sha256"; do
        if [[ "$(artifact_json_field "${work}/payload" "${field%%=*}")" != "${field#*=}" ]]; then
            rm -rf "$work"
            echo "The signed manifest at ${release_url} names something other than the installer list (${field%%=*}); nothing was installed." >&2
            return 1
        fi
    done
    if [[ "$version" != "latest" && "$(artifact_json_field "${work}/payload" tag)" != "$version" ]]; then
        rm -rf "$work"
        echo "The signed installer list at ${release_url} is not the one of ${version}; nothing was installed." >&2
        return 1
    fi
    expected=$(artifact_json_field "${work}/payload" sha256)
    rm -rf "$work"
    actual=$(sha256sum "$list" | awk '{print $1}')
    if [[ ! "$expected" =~ ^[0-9a-f]{64}$ || "$expected" != "$actual" ]]; then
        echo "The installer list of ${release_url} does not match its signed release manifest; nothing was installed." >&2
        return 1
    fi
}

# A release publishes this file with its own tag here, so the sibling installer comes from the same release.
INSTALLER_RELEASE=latest
# legacy-name: pre-2.12.1 names of the variables installer environment — customer automation; drop
# with a changelog notice (the OPFIELD_* name wins)
legacy_version_env="${LEGACY_ENV_PREFIX}SETUP_VERSION" legacy_base_env="${LEGACY_ENV_PREFIX}RELEASE_DOWNLOAD_BASE"
version="${OPFIELD_SETUP_VERSION:-${!legacy_version_env:-$INSTALLER_RELEASE}}"
base="${OPFIELD_RELEASE_DOWNLOAD_BASE:-${!legacy_base_env:-https://get.opfield.dev/opfield/releases}}"
if [[ "$version" == latest ]]; then
    release_url="${base%/}/latest/download"
else
    [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.-]+)?$ ]] || { echo 'Invalid release tag.' >&2; exit 1; }
    release_url="${base%/}/download/$version"
fi
stage=$(mktemp -d /tmp/opfield-setup-storage.XXXXXX)
trap 'rm -rf "$stage"' EXIT
curl -fsSL "$release_url/opfield-node-installers.sha256" -o "$stage/checksums"
verify_installer_list "$stage/checksums" "$release_url" "$version" || exit 1
curl -fsSL "$release_url/setup-database-node.sh" -o "$stage/setup-database-node.sh"
expected=$(awk '$2 == "setup-database-node.sh" { print $1 }' "$stage/checksums")
if command -v sha256sum >/dev/null; then
    actual=$(sha256sum "$stage/setup-database-node.sh" | awk '{print $1}')
elif command -v shasum >/dev/null; then
    actual=$(shasum -a 256 "$stage/setup-database-node.sh" | awk '{print $1}')
else
    actual=$(openssl dgst -sha256 "$stage/setup-database-node.sh" | awk '{print $NF}')
fi
[[ "$expected" =~ ^[a-f0-9]{64}$ && "$actual" == "$expected" ]] || { echo 'Checksum verification failed for setup-database-node.sh.' >&2; exit 1; }
if ! grep -Eq '^[[:space:]]*--opfield[|)]' "$stage/setup-database-node.sh"; then
    # legacy-name: the pre-2.12.1 address flags for a setup-database-node.sh of a release before 2.12.1 (a pinned
    # OPFIELD_SETUP_VERSION) — remove once the installers no longer install such a release
    args=()
    for arg in "$@"; do
        case "$arg" in
            --opfield) args+=("$LEGACY_ADDRESS_FLAG") ;;
            --opfield-cert-sha256) args+=("$LEGACY_CERT_FLAG") ;;
            *) args+=("$arg") ;;
        esac
    done
    set -- ${args[@]+"${args[@]}"}
fi
bash "$stage/setup-database-node.sh" "$@"
