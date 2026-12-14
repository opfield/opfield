#!/usr/bin/env bash
set -euo pipefail
IFS=$'\n\t'

# legacy-compat: scripts/stage-installers.sh puts scripts/legacy-compat.sh in place of this line.
# shellcheck source=legacy-compat.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/legacy-compat.sh"

# Opfield managed-database node setup.
#
# This is intentionally a thin, root-only wrapper around setup-docker-node.sh:
# the existing docker-daemon remains the only daemon binary. Storage selection
# and the capability preflight are rendered in its shared interactive flow.

GREEN='\033[0;32m'
BRAND_MINT='\033[38;2;140;176;132m'
GRAY='\033[0;90m'
BOLD='\033[1m'
NC='\033[0m'
ERROR_TAG='\033[48;2;96;61;43m\033[38;2;245;221;202m'

err() { printf '%b\n' "${ERROR_TAG} ERROR ${NC} $*" >&2; }
log() { printf '%b\n' "${GREEN}INFO${NC} $*"; }
die() {
    err "$@"
    echo "" >&2
    echo -e "${ERROR_TAG} ■ ${NC} Installation completed with errors." >&2
    echo "" >&2
    exit 1
}
command_exists() { command -v "$1" >/dev/null 2>&1; }

sha256_file() {
    local file="$1"
    if command_exists sha256sum; then
        sha256sum "$file" | awk '{print $1}'
    elif command_exists shasum; then
        shasum -a 256 "$file" | awk '{print $1}'
    elif command_exists openssl; then
        openssl dgst -sha256 "$file" | awk '{print $NF}'
    else
        die "A SHA-256 tool (sha256sum, shasum, or openssl) is required"
    fi
}

show_header() {
    echo -e "${BRAND_MINT}╭───────────────────────────────────╮${NC}"
    printf "${BRAND_MINT}│${NC} ${BOLD}${BRAND_MINT}%-33s${NC} ${BRAND_MINT}│${NC}\n" "Opfield Node Setup"
    printf "${BRAND_MINT}│${NC} ${GRAY}%-33s${NC} ${BRAND_MINT}│${NC}\n" "Database daemon installer"
    echo -e "${BRAND_MINT}╰───────────────────────────────────╯${NC}"
    echo ""
}

guide() { echo -e "${BRAND_MINT}│${NC} $*"; }
guide_blank() { echo -e "${BRAND_MINT}│${NC}"; }
guide_start() { echo -e "${BRAND_MINT}╭${NC} $*"; }

# Without -y the installer asks on the terminal. When the terminal cannot be read (no controlling terminal, or the
# read fails with EIO under sudo's pty while stdout is a pipe) nothing was answered, and a default must not stand in
# for an answer: the run counts as non-interactive, which cannot approve what it asks about.
refuse_unanswered_prompt() {
    echo "" >&2
    die "Cannot read an answer from the terminal for: $1. Run the installer from a terminal (not through a pipe such as '| tee'), or pass -y to install non-interactively."
}

prompt_choice() {
    local prompt="$1"
    local default="$2"
    local reply
    if [[ "$NON_INTERACTIVE" -eq 1 ]]; then
        echo "$default"
        return
    fi
    read -r -p "$(echo -e "${BRAND_MINT}◆${NC} ${BRAND_MINT}${prompt} [${default}]: ${NC}")" reply < /dev/tty || refuse_unanswered_prompt "$prompt"
    echo "${reply:-$default}"
}

# legacy-name: pre-2.12.1 names of the variables
# installer environment — customer automation; drop with a changelog notice. Each is read when its OPFIELD_* name is not
# set (the new name wins).
for legacy_suffix in SETUP_VERSION RELEASE_DOWNLOAD_BASE DATABASE_STORAGE_ROOT DOCKER_MODE; do
    legacy_env="${LEGACY_ENV_PREFIX}${legacy_suffix}"
    opfield_env="OPFIELD_${legacy_suffix}"
    if [[ -z "${!opfield_env:-}" && -n "${!legacy_env:-}" ]]; then
        printf -v "$opfield_env" '%s' "${!legacy_env}"
    fi
done
unset legacy_suffix legacy_env opfield_env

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

# A release publishes this file with its own tag here, so setup-docker-node.sh comes from the same release.
INSTALLER_RELEASE=latest
SETUP_VERSION="${OPFIELD_SETUP_VERSION:-$INSTALLER_RELEASE}"
RELEASE_DOWNLOAD_BASE="${OPFIELD_RELEASE_DOWNLOAD_BASE:-https://get.opfield.dev/opfield/releases}"
STORAGE_ROOT="${OPFIELD_DATABASE_STORAGE_ROOT:-}"
RUN_USER="root"
DRY_RUN=0
NON_INTERACTIVE=0
PASSTHROUGH=()
LOCAL_DOCKER_SCRIPT="$(dirname "$0")/setup-docker-node.sh"
DOWNLOADED_DOCKER_SCRIPT=""
PREFLIGHT_DIR=""
LOOP_DEVICE=""
MOUNT_DIR=""

usage() {
    cat <<'HELP'
Opfield Database Node Setup — restricted docker-daemon enrollment

Usage:
  setup-database-node.sh [options]

Options:
  --storage-root <path>   Existing or creatable local storage root used for the
                          disposable ext4 capability preflight (default:
                          /var/lib/docker-daemon/databases)
  --user root             Accepted only for compatibility; databases always run as root
  --dry-run               Validate delegated Docker setup without changing the host
  -h, --help              Show this help

All other options are forwarded to setup-docker-node.sh. The node is enrolled
only after the storage preflight succeeds.
HELP
    exit 0
}

cleanup() {
    set +e
    if [[ -n "$MOUNT_DIR" ]] && command_exists mountpoint && mountpoint -q "$MOUNT_DIR"; then
        umount "$MOUNT_DIR" >/dev/null 2>&1
    fi
    if [[ -n "$LOOP_DEVICE" ]]; then
        losetup -d "$LOOP_DEVICE" >/dev/null 2>&1
    fi
    cleanup_preflight
    if [[ -n "$DOWNLOADED_DOCKER_SCRIPT" ]]; then
        rm -f "$DOWNLOADED_DOCKER_SCRIPT"
    fi
}
trap cleanup EXIT INT TERM

cleanup_preflight() {
    [[ -n "$PREFLIGHT_DIR" ]] || return 0
    rm -f "$PREFLIGHT_DIR/test.img" >/dev/null 2>&1 || true
    rmdir "$PREFLIGHT_DIR/mnt" >/dev/null 2>&1 || true
    rmdir "$PREFLIGHT_DIR" >/dev/null 2>&1 || true
    PREFLIGHT_DIR=""
    MOUNT_DIR=""
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --storage-root)
            [[ $# -ge 2 ]] || die "--storage-root requires a path"
            STORAGE_ROOT="$2"
            shift 2
            ;;
        --user)
            [[ $# -ge 2 ]] || die "--user requires a value"
            # setup-storage-node.sh runs this installer for storage nodes.
            if [[ "$2" != "root" ]]; then
                [[ "${OPFIELD_DOCKER_MODE:-databases}" == "storage" ]] && die "Storage nodes must run docker-daemon as root."
                die "Database nodes must run docker-daemon as root."
            fi
            shift 2
            ;;
        --dry-run)
            DRY_RUN=1
            PASSTHROUGH+=("--dry-run")
            shift
            ;;
        -y|--yes)
            NON_INTERACTIVE=1
            PASSTHROUGH+=("$1")
            shift
            ;;
        --opfield)
            [[ $# -ge 2 ]] || die "--opfield requires a value"
            PASSTHROUGH+=("$1" "$2")
            shift 2
            ;;
        --opfield-cert-sha256)
            [[ $# -ge 2 ]] || die "--opfield-cert-sha256 requires a value"
            PASSTHROUGH+=("$1" "$2")
            shift 2
            ;;
        -h|--help) usage ;;
        *) PASSTHROUGH+=("$1"); shift ;;
    esac
done

[[ "$EUID" -eq 0 ]] || die "This script must be run as root (or with sudo)."

if [[ -x "$LOCAL_DOCKER_SCRIPT" ]]; then
    DOCKER_SCRIPT="$LOCAL_DOCKER_SCRIPT"
else
    command_exists curl || die "curl is required to fetch setup-docker-node.sh."
    if [[ "$SETUP_VERSION" == "latest" ]]; then
        release_url="${RELEASE_DOWNLOAD_BASE%/}/latest/download"
    else
        [[ "$SETUP_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.-]+)?$ ]] || die "Invalid release tag: ${SETUP_VERSION}"
        release_url="${RELEASE_DOWNLOAD_BASE%/}/download/${SETUP_VERSION}"
    fi
    DOWNLOADED_DOCKER_SCRIPT=$(mktemp /tmp/opfield-setup-docker.XXXXXX)
    checksums=$(mktemp /tmp/opfield-setup-checksums.XXXXXX)
    curl -fsSL "${release_url}/opfield-node-installers.sha256" -o "$checksums" ||
        die "Could not download installer checksums."
    verify_installer_list "$checksums" "$release_url" "$SETUP_VERSION" || { rm -f "$checksums"; exit 1; }
    curl -fsSL "${release_url}/setup-docker-node.sh" -o "$DOWNLOADED_DOCKER_SCRIPT" ||
        die "Could not download setup-docker-node.sh."
    expected=$(awk '$2 == "setup-docker-node.sh" { print $1 }' "$checksums")
    actual=$(sha256_file "$DOWNLOADED_DOCKER_SCRIPT")
    rm -f "$checksums"
    [[ "$expected" =~ ^[a-f0-9]{64}$ && "$actual" == "$expected" ]] ||
        die "Checksum verification failed for setup-docker-node.sh."
    chmod 700 "$DOWNLOADED_DOCKER_SCRIPT"
    DOCKER_SCRIPT="$DOWNLOADED_DOCKER_SCRIPT"
fi

# setup-docker-node performs the actual docker installation and enrollment.
# Force the restricted node's service identity and preserve the caller's flags.
export OPFIELD_DATABASE_STORAGE_ROOT="$STORAGE_ROOT"
OPFIELD_DOCKER_MODE="${OPFIELD_DOCKER_MODE:-databases}"
case "$OPFIELD_DOCKER_MODE" in
    databases|storage) export OPFIELD_DOCKER_MODE ;;
    *) die "Invalid restricted Docker mode '${OPFIELD_DOCKER_MODE}'" ;;
esac
# legacy-name: pre-2.12.1 names of the variables for a setup-docker-node.sh of a release before
# 2.12.1 (a pinned OPFIELD_SETUP_VERSION) — remove once the installers no longer install such a release
export "${LEGACY_ENV_PREFIX}DATABASE_STORAGE_ROOT=$OPFIELD_DATABASE_STORAGE_ROOT" "${LEGACY_ENV_PREFIX}DOCKER_MODE=$OPFIELD_DOCKER_MODE"
if ! grep -Eq '^[[:space:]]*--opfield\)' "$DOCKER_SCRIPT"; then
    # legacy-name: the pre-2.12.1 address flags for a setup-docker-node.sh of a release before 2.12.1 (a pinned
    # OPFIELD_SETUP_VERSION) — remove once the installers no longer install such a release
    for i in "${!PASSTHROUGH[@]}"; do
        case "${PASSTHROUGH[$i]}" in
            --opfield) PASSTHROUGH[$i]="$LEGACY_ADDRESS_FLAG" ;;
            --opfield-cert-sha256) PASSTHROUGH[$i]="$LEGACY_CERT_FLAG" ;;
        esac
    done
fi
bash "$DOCKER_SCRIPT" "${PASSTHROUGH[@]}" --user "$RUN_USER"
