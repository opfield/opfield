import { isAlwaysBlockedOutboundIp, normalizeIp } from '@/lib/ip-cidr.js';
import { LEGACY_STATE_ROOT } from '@/lib/legacy-compat.js';
import { AppError } from '@/middleware/error-handler.js';
import { isPubliclyRoutableIp } from '@/modules/nodes/node-service-address.js';
import { DEFAULT_RELAY_SERVICE_PORT } from '@/services/relay-service-endpoint.js';
import {
  HOSTING_ROLE_INSTALLERS,
  type HostingInstallerSource,
  hostingRoleInstallerFiles,
} from './hosting-installers.js';
import type { HostingRole } from './hosting-provider.types.js';
import type { InstallResultRead } from './hosting-ssh-install.js';

/** Written by a reportResult bootstrap when it ends; read through the guest agent or the install key (root-only, 0600). */
export const HOSTING_INSTALL_RESULT_FILE = '/var/lib/opfield/hosting-install.result';
const HOSTING_INSTALL_LOG_FILE = '/var/lib/opfield/hosting-install.log';
/** Held by a running bootstrap (and its installer) for its whole run. */
export const HOSTING_INSTALL_LOCK_FILE = '/var/lib/opfield/hosting-install.lock';
const HOSTING_INSTALL_LOCK_FD = 9;
/** Printed by sshKeyRemovalCommand only once the key is gone. */
export const INSTALL_KEY_REMOVED = 'OPFIELD_INSTALL_KEY_REMOVED';

function keyBlob(publicKey: string): string {
  const blob = publicKey.trim().split(/\s+/)[1] ?? '';
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) throw new AppError(500, 'HOSTING_SSH_KEY_INVALID', 'Invalid install key');
  return blob;
}

/**
 * Removes exactly this one-time key from the user's authorized_keys and prints a sentinel only when it is gone.
 * `home` is for scripts that run without a login environment (cloud-init user data may have no HOME).
 */
export function sshKeyRemovalCommand(publicKey: string, home?: string): string {
  const blob = keyBlob(publicKey);
  return [
    home ? `f=${shellArgument(`${home}/.ssh/authorized_keys`)}` : 'f="$HOME/.ssh/authorized_keys"',
    `if [ -f "$f" ]; then grep -vF '${blob}' "$f" > "$f.opfield" ; cat "$f.opfield" > "$f"; rm -f "$f.opfield"; fi`,
    `if [ ! -f "$f" ] || ! grep -qF '${blob}' "$f"; then echo ${INSTALL_KEY_REMOVED}; fi`,
  ].join('\n');
}

export interface HostingInstallResult {
  marker: string;
  exitCode: number;
  output: string[];
}

export function parseHostingInstallResult(content: string): HostingInstallResult | null {
  const lines = content.split('\n');
  const marker = lines[0]?.match(/^marker=(gw-[0-9a-f-]{36})$/)?.[1];
  const exit = lines[1]?.match(/^exit=(\d{1,3})$/)?.[1];
  if (!marker || exit === undefined) return null;
  return { marker, exitCode: Number(exit), output: lines.slice(2).filter((line) => line.trim()) };
}

/** The installer's own error lines, readable and bounded, for the operation's error message. */
export function hostingInstallFailureMessage(result: HostingInstallResult): string {
  const clean = result.output.map((line) =>
    line
      .replace(/[^\x20-\x7e]/g, '')
      .replace(/^\s*(ERROR|WARN|INFO|OK)\s+/, '')
      .trim()
  );
  const errors = result.output
    .map((line, index) => (/^\s*ERROR\b/.test(line) ? clean[index] : ''))
    .filter((line) => line && !/^Daemon log:/.test(line) && !/^Installation completed with errors/.test(line));
  const detail = (errors.length ? errors.slice(0, 2) : clean.filter(Boolean).slice(-1))
    .join(' ')
    .slice(0, 400)
    .replace(/[.\s]+$/, '');
  return `The node installer failed on the VM (exit ${result.exitCode})${detail ? `: ${detail}` : ''}. Fix the cause, then retry installation on this VM.`;
}

/** How long a cloud-init installation may run after the VM started before Opfield judges it from what it can see. */
export const CLOUD_INIT_INSTALL_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * What a cloud-init installation that has not enrolled has come to: null while it may still finish, or the error that
 * ends its operation. A failed installer ends it at once. After CLOUD_INIT_INSTALL_TIMEOUT_MS it ends unless the
 * installer is seen still running, which waits for the installation deadline. Without any read of the server (a
 * guest agent provider whose result is not there yet) it also waits for the deadline.
 */
export function cloudInitInstallVerdict(input: {
  marker: string;
  installingSince: number;
  now: number;
  /** The result file, as read from the guest. */
  content: string | null;
  /** The read over the install key, when the provider has one. */
  read: InstallResultRead | null;
}): { code: string; message: string } | null {
  const parsed = input.content ? parseHostingInstallResult(input.content) : null;
  const result = parsed?.marker === input.marker ? parsed : null;
  if (result && result.exitCode !== 0)
    return { code: 'HOSTING_INSTALL_FAILED', message: hostingInstallFailureMessage(result) };
  if (input.now - input.installingSince < CLOUD_INIT_INSTALL_TIMEOUT_MS) return null;
  const minutes = Math.round(CLOUD_INIT_INSTALL_TIMEOUT_MS / 60_000);
  // The installer removes the install key only after it succeeded, so a refused key also means it finished.
  if (result || (input.read && !input.read.reachable && input.read.keyRefused))
    return {
      code: 'HOSTING_ENROLLMENT_TIMEOUT',
      message: `The node installer finished on the VM, but the node did not connect to Opfield within ${minutes} minutes. Check that the VM can reach Opfield's enrollment address, then retry installation on this VM.`,
    };
  if (!input.read) return null;
  if (input.read.reachable) {
    if (input.read.running) return null;
    return {
      code: 'HOSTING_INSTALL_NOT_STARTED',
      message: `The VM has run for ${minutes} minutes without completing the node installer it was created with, and left no installer result. Check that the image runs cloud-init user data, then retry installation on this VM.`,
    };
  }
  return {
    code: 'HOSTING_INSTALL_TIMEOUT',
    message: `The node did not enroll within ${minutes} minutes of the VM starting, and Opfield could not read the installer result over SSH: ${input.read.reason.replace(/[.\s]+$/, '')}. Check the VM console, then retry installation on this VM.`,
  };
}

export function shellArgument(value: string): string {
  if (value.includes('\0') || /[\r\n]/.test(value))
    throw new AppError(400, 'HOSTING_BOOTSTRAP_INVALID', 'Invalid bootstrap argument');
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildHostingBootstrap(input: {
  role: HostingRole;
  opfieldAddress: string;
  token: string;
  certificateFingerprint: string;
  relayAddress?: string;
  /** The relay port; the installer's default (9443) when omitted. */
  relayServicePort?: number;
  requireCleanHost?: boolean;
  operationMarker?: string;
  expectedOperationMarker?: string;
  /** Opfield runs the script later (SSH, guest agent): first wait until cloud-init and boot-time package runs end. */
  waitForCloudInit?: boolean;
  /**
   * The provider runs the script at first boot (user data, a post-install hook). Cloud-init waits for its user data,
   * so the script must never wait for cloud-init; it only waits for boot-time package runs to release their locks.
   */
  deliveredAsUserData?: boolean;
  /**
   * The public half of the operation's install key, which the provider put on the server: removed from root's
   * authorized_keys once the installer succeeds, kept after a failure so Opfield can read the result and retry.
   */
  installKeyToRemove?: string;
  /**
   * Cloud-init runs the installer and nobody waits for it: write its exit status and last output lines to
   * HOSTING_INSTALL_RESULT_FILE, which Opfield reads through the guest agent or over the install key, so a failed installation ends at once with
   * the installer's error instead of at the bootstrap deadline. Requires operationMarker.
   */
  reportResult?: boolean;
  /** This Opfield release's published installers and their checksums (resolveHostingInstallers). */
  installers: HostingInstallerSource;
}): string {
  const main = HOSTING_ROLE_INSTALLERS[input.role];
  if (!main) throw new AppError(400, 'HOSTING_ROLE_UNSUPPORTED', 'Unsupported node role');
  const files = hostingRoleInstallerFiles(input.role);
  if (
    !/^https:\/\/[^\s'"\\]+$/.test(input.installers.baseUrl) ||
    files.some((file) => !/^[a-f0-9]{64}$/.test(input.installers.sha256[file] ?? ''))
  )
    throw new AppError(500, 'HOSTING_INSTALLERS_INVALID', 'The node installers of this release are not verified');
  if (!input.opfieldAddress || !/^sha256:[a-f0-9]{64}$/i.test(input.certificateFingerprint))
    throw new AppError(
      409,
      'HOSTING_OPFIELD_NOT_READY',
      'Configure the Opfield enrollment endpoint and certificate first'
    );
  const url = new URL(`https://${input.opfieldAddress}`);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new AppError(400, 'HOSTING_OPFIELD_INVALID', 'Invalid Opfield enrollment endpoint');
  // The enrollment token reaches the installer through its environment, never its command line (R3-04).
  const args = ['--opfield', input.opfieldAddress, '--opfield-cert-sha256', input.certificateFingerprint];
  if (input.role !== 'relay') args.push('--yes');
  // The daemon release of this Opfield's line, as the node setup commands pin it.
  if (input.installers.daemonVersion) {
    if (!/^v?\d+\.\d+\.\d+(?:-rc\.\d+)?$/.test(input.installers.daemonVersion))
      throw new AppError(500, 'HOSTING_INSTALLERS_INVALID', 'Invalid daemon release');
    args.push('--version', input.installers.daemonVersion);
  }
  if (input.role === 'builder') args.push('--mode', 'builder');
  if (input.role === 'relay') {
    if (!input.relayAddress)
      throw new AppError(400, 'HOSTING_RELAY_ADDRESS_REQUIRED', 'Relay advertised address is required');
    args.push('--advertise-address', input.relayAddress);
    if (input.relayServicePort !== undefined && input.relayServicePort !== DEFAULT_RELAY_SERVICE_PORT) {
      if (!Number.isInteger(input.relayServicePort) || input.relayServicePort < 1 || input.relayServicePort > 65535)
        throw new AppError(400, 'HOSTING_BOOTSTRAP_INVALID', 'Invalid relay port');
      args.push('--service-port', String(input.relayServicePort));
    }
  }
  const clean = input.requireCleanHost
    ? `
# A cloned template must never inherit another Opfield host identity or certificate.
# legacy-name: the legacy state root of guests installed before 2.12.1 — remove once every node reports none
if [ -s /var/lib/opfield/host-identity ] || [ -s ${LEGACY_STATE_ROOT}/host-identity ]; then
  echo 'Opfield identity already exists; refusing to adopt or reinstall a cloned identity' >&2
  exit 42
fi
`
    : '';
  if (
    [input.operationMarker, input.expectedOperationMarker].some(
      (marker) => marker && !/^gw-[0-9a-f-]{36}$/.test(marker)
    )
  )
    throw new AppError(400, 'HOSTING_BOOTSTRAP_INVALID', 'Invalid hosting operation marker');
  if (input.reportResult && !input.operationMarker)
    throw new AppError(400, 'HOSTING_BOOTSTRAP_INVALID', 'An installation result needs its operation marker');
  const report = input.reportResult
    ? `set -o pipefail
# The result names this operation, so a stale file from another attempt is never taken for this one's.
rm -f ${HOSTING_INSTALL_RESULT_FILE} ${HOSTING_INSTALL_LOG_FILE}
report_install_result() {
  { printf 'marker=%s\\n' ${shellArgument(input.operationMarker!)}; printf 'exit=%s\\n' "$1"
    tail -n 30 ${HOSTING_INSTALL_LOG_FILE} 2>/dev/null | sed -e 's/\\x1b\\[[0-9;]*m//g' | grep -v 'Token:' | cut -c1-300 || true
  } > ${HOSTING_INSTALL_RESULT_FILE}.tmp 2>/dev/null || true
  # SELinux confines the guest agent (Fedora): it may read its own temporary files, not var_lib_t.
  if command -v selinuxenabled >/dev/null 2>&1 && selinuxenabled; then chcon -t virt_qemu_ga_tmp_t ${HOSTING_INSTALL_RESULT_FILE}.tmp 2>/dev/null || true; fi
  mv -f ${HOSTING_INSTALL_RESULT_FILE}.tmp ${HOSTING_INSTALL_RESULT_FILE} 2>/dev/null || true
}
trap 'report_install_result $?' EXIT
# The bootstrap's own refusals (exit 42-48) go to the log the result is taken from; the installer's output is teed there.
exec 2>>${HOSTING_INSTALL_LOG_FILE}
`
    : '';
  if (input.installKeyToRemove) keyBlob(input.installKeyToRemove);
  const wait =
    input.waitForCloudInit || input.deliveredAsUserData
      ? hostingBootWaitScript({ cloudInit: Boolean(input.waitForCloudInit && !input.deliveredAsUserData) })
      : '';
  return `#!/bin/bash
set -eu
umask 077
mkdir -p /var/lib/opfield
# The lock also fences a timed-out installer that is still running inside the guest.
exec ${HOSTING_INSTALL_LOCK_FD}>${HOSTING_INSTALL_LOCK_FILE}
flock -n ${HOSTING_INSTALL_LOCK_FD} || { echo 'An Opfield hosting installer is already running' >&2; exit 44; }
${report}${wait}
${
  input.expectedOperationMarker
    ? `# legacy-name: markers in the legacy state root of an installation attempt before 2.12.1 — remove once every node reports none
marker=$(cat /var/lib/opfield/hosting-operation 2>/dev/null || cat ${LEGACY_STATE_ROOT}/hosting-operation 2>/dev/null || true)
if [ "$marker" != ${shellArgument(input.expectedOperationMarker)} ] && { [ -n "$marker" ] || [ -s /var/lib/opfield/host-identity ] || [ -s ${LEGACY_STATE_ROOT}/host-identity ]; }; then
  echo 'This guest is not the original hosting installation target' >&2
  exit 45
fi`
    : ''
}
${clean}
${
  input.operationMarker
    ? `mkdir -p /var/lib/opfield
printf '%s\\n' ${shellArgument(input.operationMarker)} > /var/lib/opfield/hosting-operation
`
    : ''
}
installer_dir=$(mktemp -d)
${
  input.reportResult
    ? `trap 'status=$?; rm -f "$installer_dir"/setup-*.sh; rmdir "$installer_dir"; report_install_result "$status"' EXIT`
    : `trap 'rm -f "$installer_dir"/setup-*.sh; rmdir "$installer_dir"' EXIT`
}
fetch_installer() {
local installer="$installer_dir/$1" expected="$2"
if command -v curl >/dev/null 2>&1; then
  curl --fail --silent --show-error --location --retry 3 --connect-timeout 15 --max-time 120 "${input.installers.baseUrl}/$1" -o "$installer"
elif command -v wget >/dev/null 2>&1; then
  wget --timeout=120 -qO "$installer" "${input.installers.baseUrl}/$1"
else
  echo 'The selected image needs curl or wget' >&2
  exit 43
fi
printf '%s  %s\\n' "$expected" "$installer" | sha256sum -c - >/dev/null || { echo 'Installer integrity check failed' >&2; exit 47; }
chmod 0700 "$installer"
}
# The release-staged installers of Opfield ${input.installers.release}, checked against the hashes Opfield read from
# that release's opfield-node-installers.sha256.
${files.map((file) => `fetch_installer '${file}' '${input.installers.sha256[file]}'`).join('\n')}
installer="$installer_dir/${main}"
${
  input.reportResult
    ? `OPFIELD_NODE_TOKEN=${shellArgument(input.token)} bash "$installer" ${args.map(shellArgument).join(' ')} 2>&1 | tee -a ${HOSTING_INSTALL_LOG_FILE}`
    : `OPFIELD_NODE_TOKEN=${shellArgument(input.token)} bash "$installer" ${args.map(shellArgument).join(' ')}`
}
${
  input.installKeyToRemove
    ? `# The installer succeeded (set -e): Opfield's install key leaves the server. After a failure it stays for the retry.
${installKeyRemovalScript(input.installKeyToRemove)}
`
    : ''
}`;
}

/** Removes the install key from root's authorized_keys inside a `set -e` script, never failing it. */
export function installKeyRemovalScript(publicKey: string, home = '/root'): string {
  return `(
set +e
${sshKeyRemovalCommand(publicKey, home)}
) >/dev/null 2>&1 || true`;
}

/**
 * Waits before an installer touches the package manager. With `cloudInit`, first until cloud-init has finished, unless
 * cloud-init itself runs this script: it would wait for its own user data and time out (exit 46) without installing.
 * Cloud-init that finished with errors has finished: a failed first installation leaves it in `error`, and a retry on
 * the same server must still run. Then until boot-time package runs release their locks.
 */
export function hostingBootWaitScript(options: { cloudInit: boolean }): string {
  const cloudInit = options.cloudInit
    ? `# QGA and SSH come up before cloud-init finishes package/network setup. Never race its package manager.
under_cloud_init() {
  local pid=$$ cmd
  while [ -n "$pid" ] && [ "$pid" -gt 1 ] 2>/dev/null; do
    cmd=$(tr '\\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
    case "$cmd" in *cloud-init*) return 0 ;; esac
    pid=$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$pid/status" 2>/dev/null || true)
  done
  return 1
}
if command -v cloud-init >/dev/null 2>&1 && ! under_cloud_init; then
  cloud_init_status=0
  timeout 600 cloud-init status --wait >/dev/null 2>&1 || cloud_init_status=$?
  if [ "$cloud_init_status" -eq 124 ]; then echo 'Cloud-init did not finish within 10 minutes' >&2; exit 46; fi
fi
`
    : '';
  return `${cloudInit}# Boot-time package runs (apt-daily, unattended-upgrades) hold the package locks for a while after cloud-init.
# unattended-upgrade-shutdown idles for the whole uptime and holds no lock, so only the upgrade run itself counts.
if command -v pidof >/dev/null 2>&1; then
  waited=0
  while pidof apt apt-get dpkg yum dnf apk >/dev/null 2>&1 || pgrep -f '/usr/bin/unattended-upgrade( |$)' >/dev/null 2>&1; do
    [ "$waited" -ge 600 ] && { echo 'A package manager on the server kept running for 10 minutes' >&2; exit 48; }
    sleep 5
    waited=$((waited + 5))
  done
fi`;
}

export function validateHostingOpfieldAddress(value: string, allowPrivate: boolean): void {
  let url: URL;
  try {
    url = new URL(`https://${value}`);
  } catch {
    throw new AppError(400, 'HOSTING_OPFIELD_INVALID', 'Invalid Opfield enrollment endpoint');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || !url.port)
    throw new AppError(400, 'HOSTING_OPFIELD_INVALID', 'A remotely reachable Opfield endpoint with port is required');
  // Private Proxmox connectivity is allowed. Public provider reachability is checked before ordering.
  const ip = normalizeIp(host);
  if (ip && (isAlwaysBlockedOutboundIp(ip) || (!allowPrivate && !isPubliclyRoutableIp(ip))))
    throw new AppError(
      400,
      'HOSTING_OPFIELD_PRIVATE',
      'Set a publicly reachable Opfield gRPC address in General settings so cloud nodes can connect. No VM was ordered.'
    );
}
