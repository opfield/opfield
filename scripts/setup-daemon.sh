#!/usr/bin/env bash
set -euo pipefail
IFS=$'\n\t'

# legacy-compat: scripts/stage-installers.sh puts scripts/legacy-compat.sh in place of this line.
# shellcheck source=legacy-compat.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/legacy-compat.sh"

# ── Opfield Daemon Setup — Dispatcher ───────────────────────────────
# Downloads and runs the appropriate setup script for a daemon type.
#
# Usage:
#   curl -sSL https://get.opfield.dev/opfield/releases/latest/download/setup-daemon.sh | \
#     sudo bash -s -- --type nginx --opfield opfield.example.com:9443 --token <TOKEN> --opfield-cert-sha256 sha256:<HEX>
# ────────────────────────────────────────────────────────────────────

# ── Colors ──────────────────────────────────────────────────────────
BRAND_MINT='\033[38;2;140;176;132m'
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
GRAY='\033[0;90m'
NC='\033[0m'
BOLD='\033[1m'
INFO_TAG='\033[47m\033[90m'
WARN_TAG='\033[48;2;112;97;48m\033[38;2;244;234;198m'
ERROR_TAG='\033[48;2;96;61;43m\033[38;2;245;221;202m'

# ── Defaults ────────────────────────────────────────────────────────
# legacy-name: pre-2.12.1 installer environment —
# customer automation; drop with a changelog notice. Each is read when its OPFIELD_* name is not set (the new name wins).
for legacy_suffix in SETUP_SCRIPT_DIR SETUP_VERSION RELEASE_DOWNLOAD_BASE; do
    legacy_env="${LEGACY_ENV_PREFIX}${legacy_suffix}"
    opfield_env="OPFIELD_${legacy_suffix}"
    if [[ -z "${!opfield_env:-}" && -n "${!legacy_env:-}" ]]; then
        printf -v "$opfield_env" '%s' "${!legacy_env}"
    fi
done
unset legacy_suffix legacy_env opfield_env
DAEMON_TYPE=""
LOCAL_SCRIPT_DIR="${OPFIELD_SETUP_SCRIPT_DIR:-}"
# A release publishes this file with its own tag here, so the node installers come from the same release.
INSTALLER_RELEASE=latest
SETUP_VERSION="${OPFIELD_SETUP_VERSION:-$INSTALLER_RELEASE}"
RELEASE_DOWNLOAD_BASE="${OPFIELD_RELEASE_DOWNLOAD_BASE:-https://get.opfield.dev/opfield/releases}"
PASSTHROUGH_ARGS=()

# ── Helpers ─────────────────────────────────────────────────────────
log()  { echo -e "${INFO_TAG} INFO ${NC} $*"; }
warn() { echo -e "${WARN_TAG} WARN ${NC} $*"; }
err()  { echo -e "${ERROR_TAG} ERROR ${NC} $*" >&2; }
die()  { err "$@"; exit 1; }

command_exists() { command -v "$1" &>/dev/null; }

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

mktemp_compat() {
    local prefix="${1:-/tmp/opfield-tmp}"
    local dir template

    dir="$(dirname "$prefix")"
    template="$(basename "$prefix").XXXXXX"

    mkdir -p "$dir"
    mktemp "${dir}/${template}"
}

show_logo() {
    local title="$1"
    local subtitle="$2"

    echo -e "${BRAND_MINT}╭───────────────────────────────────╮${NC}"
    printf "${BRAND_MINT}│${NC} ${BOLD}${BRAND_MINT}%-33s${NC} ${BRAND_MINT}│${NC}\n" "$title"
    printf "${BRAND_MINT}│${NC} ${GRAY}%-33s${NC} ${BRAND_MINT}│${NC}\n" "$subtitle"
    echo -e "${BRAND_MINT}╰───────────────────────────────────╯${NC}"
    echo ""
}

guide() { echo -e "${BRAND_MINT}│${NC} $*"; }
guide_blank() { echo -e "${BRAND_MINT}│${NC}"; }
guide_end() { echo -e "${BRAND_MINT}╰${NC}"; }
guide_start() { echo -e "${BRAND_MINT}╭${NC} $*"; }
selector_title() { echo -e "${BRAND_MINT}◆${NC} ${GRAY}$*${NC}"; }

prompt_menu() {
    local default="$1"
    shift
    local -a options=("$@")
    local selected=$((default - 1)) key sequence reply tty="/dev/tty" tty_device="" supports_arrow_menu=1 index
    [[ -r "$tty" && -w "$tty" && "${TERM:-dumb}" != "dumb" ]] || die "Cannot show an interactive menu — use --type flag"
    tty_device=$(tty < "$tty" 2>/dev/null || true)
    case "$tty_device" in
        /dev/ttyS*|/dev/hvc*|/dev/xvc*|/dev/console) supports_arrow_menu=0 ;;
    esac
    if [[ "$supports_arrow_menu" -eq 1 ]]; then
        render_menu() {
            local resolved="${1:-0}" rail=" "
            [[ "$resolved" -eq 1 ]] && rail="│"
            for index in "${!options[@]}"; do
                if [[ "$index" -eq "$selected" ]]; then
                    printf "${BRAND_MINT}%s${NC}  ${BRAND_MINT}●${NC} ${BOLD}%d) %s${NC}\033[K\n" "$rail" "$((index + 1))" "${options[$index]}" > "$tty"
                else
                    printf "${BRAND_MINT}%s${NC}  ${GRAY}○${NC} %d) %s\033[K\n" "$rail" "$((index + 1))" "${options[$index]}" > "$tty"
                fi
            done
            [[ "$resolved" -eq 1 ]] || printf "  ${GRAY}Use ↑/↓ and Enter${NC}\033[K\n" > "$tty"
        }
        render_menu
        while true; do
            if ! IFS= read -rsn1 key < "$tty" 2>/dev/null; then
                printf "\033[$(( ${#options[@]} + 1 ))A\r" > "$tty"
                render_menu 1
                printf "\r\033[K" > "$tty"
                break
            fi
            if [[ "$key" == $'\e' ]]; then
                IFS= read -rsn2 sequence < "$tty" 2>/dev/null || sequence=""
                key+="$sequence"
            fi
            case "$key" in
                $'\e[A') selected=$(( (selected + ${#options[@]} - 1) % ${#options[@]} )) ;;
                $'\e[B') selected=$(( (selected + 1) % ${#options[@]} )) ;;
                '')
                    printf "\033[$(( ${#options[@]} + 1 ))A\r" > "$tty"
                    render_menu 1
                    printf "\r\033[K" > "$tty"
                    echo "$((selected + 1))"
                    return
                    ;;
                *) continue ;;
            esac
            printf "\033[$(( ${#options[@]} + 1 ))A\r" > "$tty"
            render_menu
        done
    fi
    while true; do
        printf "${BRAND_MINT}◆${NC} ${BRAND_MINT}Choose [${default}]: ${NC}" > "$tty"
        # An unreadable terminal answered nothing; the default must not choose the node type.
        IFS= read -r reply < "$tty" 2>/dev/null || die "Cannot read an answer from the terminal — run the installer from a terminal, or use the --type flag"
        reply="${reply:-$default}"
        if [[ "$reply" =~ ^[0-9]+$ && "$reply" -ge 1 && "$reply" -le "${#options[@]}" ]]; then
            echo "$reply"
            return
        fi
        printf "${YELLOW}Enter a number from 1 to %d.${NC}\n" "${#options[@]}" > "$tty"
    done
}

# ── Parse Arguments ─────────────────────────────────────────────────
show_help() {
    cat <<'HELP'
Opfield Daemon Setup — downloads and runs the appropriate setup script

Usage:
  setup-daemon.sh --type <nginx|docker|storage|monitoring> [options...]

Options:
  --type <type>            Node type: nginx, docker, storage, or monitoring (databases is a legacy alias)
  --version <tag>          Opfield release tag containing the installers (default: the release
                           this installer came from)
  --script-dir <path>      Run a daemon-specific installer from a local directory
  -h, --help               Show this help

All other flags are forwarded to the daemon-specific setup script.

Examples:
  # Interactive type selection:
  sudo bash setup-daemon.sh

  # Direct nginx setup:
  sudo bash setup-daemon.sh --type nginx --opfield opfield.example.com:9443 --token <TOKEN> --opfield-cert-sha256 sha256:<HEX>

  # Docker daemon:
  sudo bash setup-daemon.sh --type docker --opfield opfield.example.com:9443 --token <TOKEN> --opfield-cert-sha256 sha256:<HEX>
HELP
    exit 0
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --type)           DAEMON_TYPE="$2"; shift 2 ;;
        --version)        SETUP_VERSION="$2"; shift 2 ;;
        --script-dir)     LOCAL_SCRIPT_DIR="$2"; shift 2 ;;
        -h|--help)        show_help ;;
        *)                PASSTHROUGH_ARGS+=("$1"); shift ;;
    esac
done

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

# ── Dependency check ────────────────────────────────────────────────
if ! command_exists curl; then
    die "curl is required but not found. Install it and retry."
fi

# ── Interactive type selection ──────────────────────────────────────
if [[ -z "$DAEMON_TYPE" ]]; then
    if [ -t 1 ] && command_exists clear; then
        clear
    fi
    show_logo "Opfield Daemon Setup" "Choose a node installer"
    selector_title "Select daemon type to install:"
    choice=$(prompt_menu "1" "nginx       — Reverse proxy node (nginx + nginx-daemon)" "docker      — Docker container management node" "storage     — Managed databases, object storage and backups" "monitoring  — System metrics agent (no nginx/docker)")
    case "$choice" in
        1|nginx)      DAEMON_TYPE="nginx" ;;
        2|docker)     DAEMON_TYPE="docker" ;;
        3|storage)    DAEMON_TYPE="storage" ;;
        databases)   DAEMON_TYPE="databases" ;;
        4|monitoring) DAEMON_TYPE="monitoring" ;;
        *) die "Invalid choice: $choice" ;;
    esac
fi

# ── Validate type ───────────────────────────────────────────────────
case "$DAEMON_TYPE" in
    nginx|docker|storage|databases|monitoring) ;;
    *) die "Unknown daemon type: $DAEMON_TYPE. Use: nginx, docker, storage, or monitoring" ;;
esac

# ── Map type to script name ─────────────────────────────────────────
case "$DAEMON_TYPE" in
    nginx)      SCRIPT_NAME="setup-node.sh" ;;
    docker)     SCRIPT_NAME="setup-docker-node.sh" ;;
    databases)  SCRIPT_NAME="setup-database-node.sh" ;;
    storage)    SCRIPT_NAME="setup-storage-node.sh" ;;
    monitoring) SCRIPT_NAME="setup-monitoring-node.sh" ;;
esac

# ── Resolve and execute ─────────────────────────────────────────────
if [[ -n "$LOCAL_SCRIPT_DIR" ]]; then
    TMPSCRIPT="${LOCAL_SCRIPT_DIR%/}/${SCRIPT_NAME}"
    [[ -f "$TMPSCRIPT" ]] || die "Local installer not found: ${TMPSCRIPT}"
    log "Running local ${SCRIPT_NAME}..."
else
    if [[ "$SETUP_VERSION" == "latest" ]]; then
        RELEASE_URL="${RELEASE_DOWNLOAD_BASE%/}/latest/download"
    else
        [[ "$SETUP_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.-]+)?$ ]] || die "Invalid release tag: ${SETUP_VERSION}"
        RELEASE_URL="${RELEASE_DOWNLOAD_BASE%/}/download/${SETUP_VERSION}"
    fi
    TMPDIR=$(mktemp -d /tmp/opfield-setup.XXXXXX)
    trap 'rm -rf "$TMPDIR"' EXIT
    CHECKSUMS="${TMPDIR}/opfield-node-installers.sha256"
    log "Downloading verified ${SCRIPT_NAME} from Opfield releases..."
    curl -fsSL "${RELEASE_URL}/opfield-node-installers.sha256" -o "$CHECKSUMS" ||
        die "Failed to download installer checksums from ${RELEASE_URL}"
    verify_installer_list "$CHECKSUMS" "$RELEASE_URL" "$SETUP_VERSION" || exit 1

    fetch_verified() {
        local name="$1" target="${TMPDIR}/$1" expected actual
        expected=$(awk -v name="$name" '$2 == name { print $1 }' "$CHECKSUMS")
        [[ "$expected" =~ ^[a-f0-9]{64}$ ]] || die "Missing or invalid checksum for ${name}"
        curl -fsSL "${RELEASE_URL}/${name}" -o "$target" || die "Failed to download ${name} from ${RELEASE_URL}"
        actual=$(sha256_file "$target")
        [[ "$actual" == "$expected" ]] || die "Checksum verification failed for ${name}"
        chmod 700 "$target"
    }

    fetch_verified "$SCRIPT_NAME"
    if [[ "$DAEMON_TYPE" == "databases" || "$DAEMON_TYPE" == "storage" ]]; then
        fetch_verified setup-docker-node.sh
    fi
    if [[ "$DAEMON_TYPE" == "storage" ]]; then
        fetch_verified setup-database-node.sh
    fi
    TMPSCRIPT="${TMPDIR}/${SCRIPT_NAME}"
    log "Running ${SCRIPT_NAME}..."
fi
echo ""

bash "$TMPSCRIPT" "${PASSTHROUGH_ARGS[@]}"
