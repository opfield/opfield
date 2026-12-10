import { describe, expect, it } from 'vitest';
import { AppError } from '@/middleware/error-handler.js';
import type { HostingOperationRow } from './hosting-operations.service.js';
import type { HostingProviderAdapter, HostingResourceSnapshot } from './hosting-provider.types.js';
import {
  createSshInstallKey,
  HostingSshInstaller,
  initialSshInstallState,
  retryInstallTransport,
  type SshInstallState,
} from './hosting-ssh-install.js';

const key = createSshInstallKey('gw-test');
const resource = {
  remoteId: '42',
  addresses: [{ ip: '203.0.113.7', direct: true }],
} as unknown as HostingResourceSnapshot;

function operation(overrides: Partial<HostingOperationRow> & { state?: Partial<SshInstallState> } = {}) {
  const { state, ...row } = overrides;
  return {
    id: '0f9d3c4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
    action: 'create',
    phase: 'installing',
    actorId: null,
    resourceId: 'r1',
    nodeId: 'n1',
    encryptedBootstrap: 'encrypted-bootstrap',
    result: { sshInstall: { ...initialSshInstallState(), providerKey: 'deleted', ...state } },
    ...row,
  } as HostingOperationRow;
}

function installer(ssh: {
  readHostKeyForHosting?: () => Promise<string>;
  executeWithKeyForHosting?: (input: { prepare: () => Promise<string> }) => Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
    sent: true;
  }>;
}) {
  const finished: unknown[][] = [];
  const updates: Record<string, unknown>[] = [];
  const operations = {
    update: async (row: HostingOperationRow, patch: Record<string, unknown>) => {
      updates.push(patch);
      return { ...row, ...patch } as HostingOperationRow;
    },
    dispatch: async (row: HostingOperationRow) => row,
    finish: async (...args: unknown[]) => {
      finished.push(args);
      return args[0] as HostingOperationRow;
    },
  };
  const instance = new HostingSshInstaller({
    operations: operations as never,
    ssh: {
      readHostKeyForHosting: ssh.readHostKeyForHosting ?? (async () => 'SHA256:host'),
      executeWithKeyForHosting: (ssh.executeWithKeyForHosting ?? (async () => ({}))) as never,
    },
    audit: { log: async () => undefined } as never,
    retainKey: (row) => (row.encryptedBootstrap ? 'retained-key' : null),
  });
  return { instance, finished, updates };
}

const adapter = {} as HostingProviderAdapter;

describe('HostingSshInstaller install key', () => {
  it('keeps the install key of a failed installation for the retry, and drops it on success', async () => {
    const { instance, finished } = installer({});
    await instance.finish(adapter, operation(), 'failed', undefined, { code: 'HOSTING_INSTALL_FAILED', message: 'x' });
    await instance.finish(adapter, operation(), 'ready', { nodeId: 'n1' });
    await instance.finish(adapter, operation({ state: { guestKey: 'removed' } }), 'failed', undefined, {
      code: 'HOSTING_ENROLLMENT_TIMEOUT',
      message: 'x',
    });
    expect(finished[0][2]).toMatchObject({ installKeyRetained: true });
    expect(finished[0][5]).toBe('retained-key');
    expect(finished[1][2]).toEqual({ nodeId: 'n1' });
    expect(finished[1][5]).toBeNull();
    // The installer already removed the key from the server: nothing worth keeping.
    expect(finished[2][5]).toBeNull();
  });

  it('reads the installer result over the pinned key, only reading, and at most every 30 seconds', async () => {
    const commands: string[] = [];
    const { instance } = installer({
      executeWithKeyForHosting: async ({ prepare }) => {
        commands.push(await prepare());
        return {
          exitCode: 0,
          stdout: 'marker=gw-x\nexit=1\nERROR boom\nOPFIELD_INSTALLER_RUNNING\n',
          stderr: '',
          sent: true,
        };
      },
    });
    const first = await instance.readResult(operation(), resource, key);
    expect(first.read).toEqual({ reachable: true, content: 'marker=gw-x\nexit=1\nERROR boom', running: true });
    expect((first.row.result?.sshInstall as SshInstallState).hostFingerprint).toBe('SHA256:host');
    expect(commands[0]).toContain('cat /var/lib/opfield/hosting-install.result');
    expect(commands[0]).not.toMatch(/\brm\b|\bmv\b|authorized_keys/);
    expect((await instance.readResult(first.row, resource, key)).read).toBeNull();
    expect((await instance.readResult(first.row, resource, key, Date.now() + 1)).read).not.toBeNull();
    expect(commands).toHaveLength(2);
  });

  it('reports a refused key as unreachable, and a changed host key stops the operation', async () => {
    const refused = installer({
      executeWithKeyForHosting: async () => {
        throw Object.assign(new AppError(401, 'SSH_AUTHENTICATION_FAILED', 'Opfield could not authenticate'), {
          sent: false,
        });
      },
    });
    expect((await refused.instance.readResult(operation(), resource, key)).read).toMatchObject({
      reachable: false,
      keyRefused: true,
    });
    const changed = installer({
      executeWithKeyForHosting: async () => {
        throw new AppError(409, 'HOSTING_SSH_HOST_KEY_MISMATCH', 'Host key changed');
      },
    });
    await expect(changed.instance.readResult(operation(), resource, key)).rejects.toMatchObject({
      code: 'HOSTING_SSH_HOST_KEY_MISMATCH',
    });
  });

  it('fails a retry at once when the server refuses the kept install key', async () => {
    const { instance, finished } = installer({
      executeWithKeyForHosting: async () => {
        throw Object.assign(new AppError(401, 'SSH_AUTHENTICATION_FAILED', 'Opfield could not authenticate'), {
          sent: false,
        });
      },
    });
    const retry = operation({ action: 'install', state: { address: '203.0.113.7', hostFingerprint: 'SHA256:host' } });
    await instance.install(retry, resource, key, async () => 'script', adapter);
    expect(finished[0][1]).toBe('failed');
    expect(finished[0][3]).toMatchObject({ code: 'HOSTING_INSTALL_KEY_REFUSED' });
  });
});

describe('retryInstallTransport', () => {
  it('prefers the guest agent, then a chosen SSH connection, then the kept install key', () => {
    expect(retryInstallTransport({ guestAgent: true, installKeyRetained: true })).toBe('guest-agent');
    expect(retryInstallTransport({ guestAgent: false, sshConnectorId: 'c', installKeyRetained: true })).toBe(
      'ssh-connector'
    );
    expect(retryInstallTransport({ guestAgent: false, installKeyRetained: true })).toBe('install-key');
    expect(() => retryInstallTransport({ guestAgent: false, installKeyRetained: false })).toThrow(
      expect.objectContaining({ code: 'HOSTING_INSTALL_TRANSPORT_REQUIRED' })
    );
  });
});
