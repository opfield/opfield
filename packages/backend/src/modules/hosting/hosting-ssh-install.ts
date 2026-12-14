import { and, eq, isNull } from 'drizzle-orm';
import ssh2 from 'ssh2';
import type { DrizzleClient } from '@/db/client.js';
import { nodes } from '@/db/schema/index.js';
import { normalizeIp } from '@/lib/ip-cidr.js';
import { passwordHashPool } from '@/lib/password-hash-pool.js';
import { AppError } from '@/middleware/error-handler.js';
import type { AuditService } from '@/modules/audit/audit.service.js';
import type { ExternalSshService } from '@/modules/integrations/external-ssh.service.js';
import { isSshOperationCancelled } from '@/modules/integrations/external-ssh-transport.js';
import { createNodeEnrollmentToken, nodeEnrollmentTokenExpiresAt } from '@/modules/nodes/node-enrollment-token.js';
import {
  HOSTING_INSTALL_LOCK_FILE,
  HOSTING_INSTALL_RESULT_FILE,
  INSTALL_KEY_REMOVED as KEY_REMOVED,
  sshKeyRemovalCommand,
} from './hosting-bootstrap.js';
import type { HostingOperationRow, HostingOperationsService } from './hosting-operations.service.js';
import type { HostingProviderAdapter, HostingResourceSnapshot } from './hosting-provider.types.js';

/** Enrollment tokens sent over the one-time SSH channel are single use and expire quickly. */
export const SSH_INSTALL_TOKEN_TTL_MS = 30 * 60 * 1000;
const SSH_USER = 'root';
const MAX_PROVIDER_KEY_ATTEMPTS = 20;
const MAX_GUEST_KEY_ATTEMPTS = 3;

/** Private key lives only in the operation's encrypted bootstrap payload, which finish() clears. */
export type SshInstallKey = { privateKey: string; publicKey: string };
type Outcome = {
  phase: 'ready' | 'failed';
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
};
/** Persisted in `result.sshInstall`: the TOFU pin and both key cleanups. Never holds key material. */
export interface SshInstallState {
  address?: string;
  hostFingerprint?: string;
  pinnedAt?: string;
  exitCode?: number | null;
  providerKey: 'pending' | 'deleted' | 'failed';
  providerKeyAttempts: number;
  providerKeyError?: string;
  guestKey: 'pending' | 'removed' | 'failed' | 'retained';
  guestKeyAttempts: number;
  /** Set once the installer was sent again after its first session was lost with an Opfield restart. */
  redispatched?: boolean;
  /** Tail of a failed installer's output, without colours or enrollment tokens. */
  diagnostics?: string;
  deferred?: Outcome;
}

export function createSshInstallKey(marker: string): SshInstallKey {
  const pair = ssh2.utils.generateKeyPairSync('ed25519', { comment: marker });
  return { privateKey: pair.private, publicKey: pair.public.trim() };
}
const INSTALL_DIAGNOSTICS_MAX_CHARS = 4000;
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

/** The end of a failed installer's output, so the operator sees why without guest access. */
export function installDiagnostics(output: { stdout: string; stderr?: string }): string {
  const text = [output.stdout, output.stderr ?? '']
    .filter((part) => part.trim().length > 0)
    .join('\n')
    .replace(ANSI_ESCAPE, '')
    .replace(/opf_node_[A-Za-z0-9_]+/g, 'opf_node_[redacted]')
    // legacy-name: node enrollment tokens issued before 2.12.1 — remove once 2.12.0 is no longer an update source
    .replace(/gw_node_[A-Za-z0-9_]+/g, 'opf_node_[redacted]')
    .replace(/(--token\s+)\S+/g, '$1[redacted]')
    .trim();
  return text.length > INSTALL_DIAGNOSTICS_MAX_CHARS ? text.slice(-INSTALL_DIAGNOSTICS_MAX_CHARS) : text;
}

/** The operation error for an installer that exited non-zero, naming its last output line. */
export function installFailure(output: { exitCode: number | null; stdout?: string; stderr?: string }): {
  code: string;
  message: string;
} {
  const diagnostics = installDiagnostics({ stdout: output.stdout ?? '', stderr: output.stderr });
  return {
    code: 'HOSTING_INSTALL_FAILED',
    message: `Installation exited with code ${output.exitCode ?? 'unknown'}${
      diagnostics ? `: ${lastDiagnosticLine(diagnostics)}` : ''
    }. Fix the cause, then retry installation on this VM.`,
  };
}

function lastDiagnosticLine(diagnostics: string): string {
  const line =
    diagnostics
      .split('\n')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .at(-1) ?? '';
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

export { sshKeyRemovalCommand };

/**
 * How a retried installation reaches its VM: the provider's guest agent, else the chosen SSH connection, else the
 * install key the failed attempt kept on the VM. Without any of them the retry is refused before anything is reserved.
 */
export function retryInstallTransport(input: {
  guestAgent: boolean;
  sshConnectorId?: string;
  installKeyRetained: boolean;
}): 'guest-agent' | 'ssh-connector' | 'install-key' {
  if (input.guestAgent) return 'guest-agent';
  if (input.sshConnectorId) return 'ssh-connector';
  if (input.installKeyRetained) return 'install-key';
  throw new AppError(409, 'HOSTING_INSTALL_TRANSPORT_REQUIRED', 'Select a trusted SSH connection for this existing VM');
}

export function initialSshInstallState(): SshInstallState {
  return { providerKey: 'pending', providerKeyAttempts: 0, guestKey: 'pending', guestKeyAttempts: 0 };
}
/** The installer runs from a private temp file (it carries the enrollment token), never from stdin. */
export function sshInstallCommand(script: string, publicKey: string): string {
  const encoded = Buffer.from(script, 'utf8').toString('base64');
  return [
    'umask 077',
    'script="$(mktemp)"',
    `printf '%s' '${encoded}' | base64 -d > "$script"`,
    'bash "$script"',
    'status=$?',
    'rm -f "$script"',
    `if [ "$status" -eq 0 ]; then\n${sshKeyRemovalCommand(publicKey)}\nfi`,
    'exit "$status"',
  ].join('\n');
}

/** Rotates the pending node token right before dispatch: 30 minutes, single use (cleared at enrollment). */
export async function rotateSshInstallToken(db: DrizzleClient, nodeId: string): Promise<string> {
  const token = createNodeEnrollmentToken();
  const [node] = await db
    .update(nodes)
    .set({
      enrollmentTokenHash: await passwordHashPool.hash(token.token, 10, { wait: true }),
      enrollmentTokenSelector: token.selector,
      enrollmentTokenExpiresAt: nodeEnrollmentTokenExpiresAt(new Date(), SSH_INSTALL_TOKEN_TTL_MS),
    })
    .where(and(eq(nodes.id, nodeId), eq(nodes.status, 'pending'), isNull(nodes.certificateSerial)))
    .returning({ id: nodes.id });
  if (!node)
    throw new AppError(409, 'HOSTING_NODE_ALREADY_ENROLLED', 'The node already enrolled; no installer was sent');
  return token.token;
}

export function sshInstallState(row: Pick<HostingOperationRow, 'result'>): SshInstallState | null {
  const state = row.result?.sshInstall;
  return state && typeof state === 'object' ? (state as SshInstallState) : null;
}

type Deps = {
  operations: Pick<HostingOperationsService, 'update' | 'dispatch' | 'finish'>;
  ssh: Pick<ExternalSshService, 'readHostKeyForHosting' | 'executeWithKeyForHosting'>;
  audit: Pick<AuditService, 'log'>;
  /**
   * The operation's install key, encrypted on its own, for a failed operation to keep: the key is still on the server,
   * and Retry installation uses it instead of a separate SSH connection. Null when the operation has no install key.
   */
  retainKey?: (row: HostingOperationRow) => string | null;
};

/** What a read of the guest's installation state over the install key found. */
export type InstallResultRead =
  /** `keyRefused`: the server answered and refused the install key (the installer removes it once it succeeded). */
  | { reachable: false; reason: string; keyRefused?: boolean }
  | { reachable: true; content: string | null; running: boolean };

const INSTALLER_RUNNING = 'OPFIELD_INSTALLER_RUNNING';
/** A cloud-init installation is read over SSH at most this often. */
export const INSTALL_RESULT_READ_INTERVAL_MS = 30_000;

/** Prints the result file, then a sentinel while a bootstrap still holds the installation lock. Reads only. */
export function installResultReadCommand(): string {
  return [
    `cat ${HOSTING_INSTALL_RESULT_FILE} 2>/dev/null || true`,
    `if [ -e ${HOSTING_INSTALL_LOCK_FILE} ] && command -v flock >/dev/null 2>&1 && ! flock -n ${HOSTING_INSTALL_LOCK_FILE} true; then echo ${INSTALLER_RUNNING}; fi`,
  ].join('\n');
}

export function parseInstallResultRead(stdout: string): { content: string | null; running: boolean } {
  const lines = stdout.split('\n');
  const running = lines.some((line) => line.trim() === INSTALLER_RUNNING);
  const content = lines
    .filter((line) => line.trim() !== INSTALLER_RUNNING)
    .join('\n')
    .trim();
  return { content: content || null, running };
}

/**
 * Installs Opfield on a server created without user data: SSH as root with the operation's one-time key,
 * host key trusted on first use and pinned for the rest of the operation, then both key cleanups.
 */
export class HostingSshInstaller {
  /** Operations whose SSH session runs in this process; a dispatched one missing here lost its session. */
  private readonly inFlight = new Set<string>();
  /** When each operation's guest was last read for an installation result, so a tick every few seconds stays cheap. */
  private readonly resultReads = new Map<string, { at: number; read: InstallResultRead }>();

  constructor(private readonly deps: Deps) {}

  isInFlight(operationId: string): boolean {
    return this.inFlight.has(operationId);
  }

  private save(row: HostingOperationRow, state: SshInstallState, patch: Record<string, unknown> = {}) {
    return this.deps.operations.update(row, { ...patch, result: { ...row.result, sshInstall: state } });
  }
  private async audit(row: HostingOperationRow, action: string, details: Record<string, unknown>) {
    await this.deps.audit.log({
      userId: row.actorId ?? null,
      action,
      resourceType: 'hosting-operation',
      resourceId: row.id,
      details: { resourceId: row.resourceId, nodeId: row.nodeId, ...details },
    });
  }
  private wait(row: HostingOperationRow, message: string) {
    return this.deps.operations.update(row, {
      phase: 'provisioning',
      errorCode: 'HOSTING_SSH_INSTALL_WAITING',
      errorMessage: message,
    });
  }

  /**
   * The server's public address with its SSH host key, trusted on first use and pinned in the operation; a later
   * different address stops the operation. `waiting` says what the server does not offer yet.
   */
  private async pin(
    row: HostingOperationRow,
    resource: HostingResourceSnapshot
  ): Promise<{ row: HostingOperationRow } | { waiting: string }> {
    const state = sshInstallState(row) ?? initialSshInstallState();
    const direct = resource.addresses.filter((address) => address.direct).map((address) => address.ip);
    const address = direct.find((ip) => !ip.includes(':')) ?? direct[0];
    if (!address) return { waiting: 'Waiting for the new server to receive a public address' };
    if (state.address && normalizeIp(state.address) !== normalizeIp(address))
      throw new AppError(
        409,
        'HOSTING_SSH_TARGET_CHANGED',
        'The server address changed after its SSH host key was pinned; no installer was sent'
      );
    if (state.hostFingerprint) return { row: state.address ? row : await this.save(row, { ...state, address }) };
    let hostFingerprint: string;
    try {
      hostFingerprint = await this.deps.ssh.readHostKeyForHosting(address);
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 403) throw error;
      return { waiting: 'Waiting for SSH on the new server' };
    }
    row = await this.save(row, { ...state, address, hostFingerprint, pinnedAt: new Date().toISOString() });
    await this.audit(row, 'hosting.install.ssh_host_key_pinned', { address, hostFingerprint });
    return { row };
  }

  /**
   * Reads, over the operation's install key, the result a cloud-init bootstrap left on the server and whether one is
   * still running. Sends nothing that changes the server. At most once per INSTALL_RESULT_READ_INTERVAL_MS per
   * operation, unless the last read is older than `freshAfter` (a deadline that needs a read made after it); an
   * unreachable server is a read result, not an error. A changed host key still stops the operation.
   */
  async readResult(
    row: HostingOperationRow,
    resource: HostingResourceSnapshot,
    key: SshInstallKey,
    freshAfter = 0
  ): Promise<{ row: HostingOperationRow; read: InstallResultRead | null }> {
    const last = this.resultReads.get(row.id);
    if (last && last.at >= freshAfter && Date.now() - last.at < INSTALL_RESULT_READ_INTERVAL_MS)
      return { row, read: null };
    let read: InstallResultRead;
    let pinned: { row: HostingOperationRow } | { waiting: string };
    try {
      pinned = await this.pin(row, resource);
    } catch (error) {
      if (!(error instanceof AppError) || error.code === 'HOSTING_SSH_TARGET_CHANGED') throw error;
      // Egress policy refusing the address: nothing to read, and nothing that ends the installation by itself.
      pinned = { waiting: error.message };
    }
    if ('waiting' in pinned) read = { reachable: false, reason: pinned.waiting };
    else {
      row = pinned.row;
      const state = sshInstallState(row)!;
      try {
        const output = await this.deps.ssh.executeWithKeyForHosting({
          address: state.address!,
          username: SSH_USER,
          privateKey: key.privateKey,
          hostFingerprint: state.hostFingerprint!,
          prepare: async () => installResultReadCommand(),
        });
        read = { reachable: true, ...parseInstallResultRead(output.stdout) };
      } catch (error) {
        if (error instanceof AppError && error.code === 'HOSTING_SSH_HOST_KEY_MISMATCH') throw error;
        read = {
          reachable: false,
          reason: error instanceof AppError ? error.message : 'Opfield could not connect to the server over SSH',
          ...(error instanceof AppError && error.code === 'SSH_AUTHENTICATION_FAILED' ? { keyRefused: true } : {}),
        };
      }
    }
    this.resultReads.set(row.id, { at: Date.now(), read });
    return { row, read };
  }

  /** The last result read of an operation, if any. */
  lastResultRead(operationId: string): InstallResultRead | null {
    return this.resultReads.get(operationId)?.read ?? null;
  }

  /** One installation tick on a running server. Anything before `prepare` provably sent nothing. */
  async install(
    row: HostingOperationRow,
    resource: HostingResourceSnapshot,
    key: SshInstallKey,
    script: () => Promise<string>,
    adapter: HostingProviderAdapter,
    signal?: AbortSignal
  ): Promise<HostingOperationRow> {
    const pinned = await this.pin(row, resource);
    if ('waiting' in pinned) return this.wait(row, pinned.waiting);
    row = pinned.row;
    let state = sshInstallState(row)!;
    const address = state.address!;
    let output: { exitCode: number | null; stdout: string; stderr?: string };
    this.inFlight.add(row.id);
    try {
      output = await this.deps.ssh.executeWithKeyForHosting({
        address,
        username: SSH_USER,
        privateKey: key.privateKey,
        hostFingerprint: state.hostFingerprint!,
        prepare: async () => {
          const command = sshInstallCommand(await script(), key.publicKey);
          row = await this.deps.operations.update(row, {
            dispatchStartedAt: null,
            errorCode: null,
            errorMessage: null,
          });
          row = await this.deps.operations.dispatch(row, 'installing');
          await this.audit(row, 'hosting.install.ssh_dispatched', { address, hostFingerprint: state.hostFingerprint });
          return command;
        },
        signal,
      });
    } catch (error) {
      this.inFlight.delete(row.id);
      if (isSshOperationCancelled(error)) {
        // Opfield is shutting down and ended the session. Before dispatch nothing was sent. After it,
        // the installer outcome is unknown, exactly as after a crash: the operation stays dispatched
        // and completes when the node enrolls, or fails at its bootstrap deadline.
        if ((error as { sent?: boolean }).sent !== false)
          await this.audit(row, 'hosting.install.ssh_interrupted', { address }).catch(() => undefined);
        return row;
      }
      const code = error instanceof AppError ? error.code : '';
      // A retry reaches a server that has run for a while: a refused install key was removed from it, and waiting
      // for it would only end at the installation deadline.
      if (
        (error as { sent?: boolean }).sent === false &&
        code === 'SSH_AUTHENTICATION_FAILED' &&
        row.action === 'install'
      )
        return this.finish(adapter, row, 'failed', undefined, {
          code: 'HOSTING_INSTALL_KEY_REFUSED',
          message:
            "The server no longer accepts Opfield's install key (it was removed from root's authorized_keys). Retry installation with a trusted SSH connection to this VM.",
        });
      if ((error as { sent?: boolean }).sent === false && code !== 'HOSTING_SSH_HOST_KEY_MISMATCH')
        return this.wait(
          row,
          `Waiting for SSH login on the new server${error instanceof AppError ? `: ${error.message}` : ''}`
        );
      throw error;
    }
    this.inFlight.delete(row.id);
    const installed = output.exitCode === 0;
    const diagnostics = installed ? undefined : installDiagnostics(output);
    state = {
      ...state,
      exitCode: output.exitCode,
      guestKey: installed ? (output.stdout.includes(KEY_REMOVED) ? 'removed' : 'failed') : 'retained',
      guestKeyAttempts: installed ? 1 : 0,
      diagnostics,
    };
    row = await this.save(row, state);
    await this.audit(row, 'hosting.install.ssh_completed', { exitCode: output.exitCode, guestKey: state.guestKey });
    if (state.guestKey === 'failed') row = await this.removeGuestKey(row, key);
    // finish() owns the key cleanup attempt (and its deferral) for the failure outcome.
    if (!installed) return this.finish(adapter, row, 'failed', undefined, installFailure(output));
    row = await this.releaseProviderKey(row, adapter);
    return this.deps.operations.update(row, { phase: 'installing', dispatchStartedAt: null });
  }

  /** Reconnects only with the pinned host key; never re-trusts a new one. */
  private async removeGuestKey(row: HostingOperationRow, key: SshInstallKey): Promise<HostingOperationRow> {
    const state = sshInstallState(row)!;
    let removed = false;
    try {
      const output = await this.deps.ssh.executeWithKeyForHosting({
        address: state.address!,
        username: SSH_USER,
        privateKey: key.privateKey,
        hostFingerprint: state.hostFingerprint!,
        prepare: async () => sshKeyRemovalCommand(key.publicKey),
      });
      removed = output.exitCode === 0 && output.stdout.includes(KEY_REMOVED);
    } catch {
      removed = false;
    }
    const next = { ...state, guestKey: removed ? 'removed' : 'failed', guestKeyAttempts: state.guestKeyAttempts + 1 };
    row = await this.save(row, next as SshInstallState);
    if (removed) await this.audit(row, 'hosting.install.ssh_guest_key_removed', {});
    return row;
  }

  async releaseProviderKey(row: HostingOperationRow, adapter: HostingProviderAdapter): Promise<HostingOperationRow> {
    const state = sshInstallState(row);
    if (!state || state.providerKey === 'deleted') return row;
    try {
      if (!adapter.releaseInstallKey)
        throw new AppError(409, 'HOSTING_SSH_KEY_CLEANUP_UNSUPPORTED', 'Provider cannot delete install keys');
      const { deleted } = await adapter.releaseInstallKey(`gw-${row.id}`);
      row = await this.save(row, {
        ...state,
        providerKey: 'deleted',
        providerKeyAttempts: state.providerKeyAttempts + 1,
        providerKeyError: undefined,
      });
      await this.audit(row, 'hosting.install.ssh_key_released', { deleted });
      return row;
    } catch (error) {
      const attempts = state.providerKeyAttempts + 1;
      row = await this.save(row, {
        ...state,
        providerKey: 'failed',
        providerKeyAttempts: attempts,
        providerKeyError: error instanceof AppError ? error.message : 'Provider key cleanup failed',
      });
      if (attempts >= MAX_PROVIDER_KEY_ATTEMPTS)
        await this.audit(row, 'hosting.install.ssh_key_cleanup_failed', { attempts });
      return row;
    }
  }

  /**
   * Terminal outcomes wait for the provider key cleanup (bounded). A deferred outcome keeps the operation
   * reconcilable in `unknown` and drops the private key immediately.
   */
  async finish(
    adapter: HostingProviderAdapter | undefined,
    row: HostingOperationRow,
    phase: 'ready' | 'failed',
    result?: Record<string, unknown>,
    error?: { code: string; message: string }
  ) {
    this.resultReads.delete(row.id);
    if (sshInstallState(row) && sshInstallState(row)!.providerKey !== 'deleted' && adapter)
      row = await this.releaseProviderKey(row, adapter);
    const state = sshInstallState(row);
    // A failed installation keeps its install key while the server may still hold it, for Retry installation.
    const retained =
      phase === 'failed' && state && state.guestKey !== 'removed' ? (this.deps.retainKey?.(row) ?? null) : null;
    const outcome = retained ? { ...result, installKeyRetained: true } : result;
    if (!state || state.providerKey === 'deleted' || state.providerKeyAttempts >= MAX_PROVIDER_KEY_ATTEMPTS)
      return this.deps.operations.finish(row, phase, outcome, error, undefined, retained);
    return this.save(
      row,
      { ...state, deferred: { phase, result: outcome, error } },
      {
        phase: 'unknown',
        encryptedBootstrap: retained,
        errorCode: 'HOSTING_SSH_KEY_CLEANUP_PENDING',
        errorMessage: 'Waiting to delete the one-time SSH install key from the provider account',
      }
    );
  }

  /** Runs first on every tick: deferred outcomes and pending cleanups. `done` stops the tick. */
  async resume(
    row: HostingOperationRow,
    adapter: HostingProviderAdapter,
    key: () => SshInstallKey | undefined
  ): Promise<{ row: HostingOperationRow; done: boolean }> {
    const state = sshInstallState(row);
    if (!state) return { row, done: false };
    if (state.deferred) {
      const outcome = state.deferred;
      row = await this.releaseProviderKey(row, adapter);
      const current = sshInstallState(row)!;
      if (current.providerKey !== 'deleted' && current.providerKeyAttempts < MAX_PROVIDER_KEY_ATTEMPTS)
        return { row, done: true };
      const { deferred: _deferred, ...recorded } = current;
      await this.deps.operations.finish(
        row,
        outcome.phase,
        { ...outcome.result, sshInstall: recorded },
        outcome.error,
        undefined,
        outcome.result?.installKeyRetained ? row.encryptedBootstrap : null
      );
      return { row, done: true };
    }
    if (state.exitCode !== undefined && state.providerKey !== 'deleted')
      row = await this.releaseProviderKey(row, adapter);
    const installKey = row.encryptedBootstrap ? key() : undefined;
    if (state.guestKey === 'failed' && state.guestKeyAttempts < MAX_GUEST_KEY_ATTEMPTS && installKey)
      row = await this.removeGuestKey(row, installKey);
    return { row, done: false };
  }
}
