import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildHostingBootstrap,
  CLOUD_INIT_INSTALL_TIMEOUT_MS,
  cloudInitInstallVerdict,
  hostingBootWaitScript,
  installKeyRemovalScript,
} from './hosting-bootstrap.js';

const token = 'opf_node_v2_0123456789abcdef_secretsecretsecretsecretsecretsecret';

function bootstrap(role: 'docker' | 'databases') {
  return buildHostingBootstrap({
    role,
    opfieldAddress: 'opfield.example.com:9443',
    token,
    certificateFingerprint: `sha256:${'a'.repeat(64)}`,
    installers: {
      release: 'v2.12.9',
      baseUrl: 'https://get.opfield.dev/opfield/releases/download/v2.12.9',
      sha256: { 'setup-docker-node.sh': 'b'.repeat(64), 'setup-database-node.sh': 'c'.repeat(64) },
      daemonVersion: null,
    },
  });
}

describe('buildHostingBootstrap', () => {
  it('hands the enrollment token to the installer through its environment, never its command line', () => {
    for (const role of ['docker', 'databases'] as const) {
      const script = bootstrap(role);
      const run = script.split('\n').find((line) => line.includes('bash "$installer"'));
      expect(run).toBeDefined();
      expect(run).toMatch(new RegExp(`^OPFIELD_NODE_TOKEN='${token}' bash "\\$installer" `));
      expect(run!.slice(run!.indexOf('bash "$installer"'))).not.toContain(token);
      expect(script).not.toContain('--token');
    }
  });
});

const installKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGVSPDBP1vX6vQnTq0bKk5bG0r8b8VbWrr1J0cXPq3Fz gw-test';
const marker = 'gw-0f9d3c4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f';

function userDataBootstrap() {
  return buildHostingBootstrap({
    role: 'docker',
    opfieldAddress: 'opfield.example.com:9443',
    token,
    certificateFingerprint: `sha256:${'a'.repeat(64)}`,
    deliveredAsUserData: true,
    reportResult: true,
    operationMarker: marker,
    installKeyToRemove: installKey,
    installers: {
      release: 'v2.13.9',
      baseUrl: 'https://get.opfield.dev/opfield/releases/download/v2.13.9',
      sha256: { 'setup-docker-node.sh': 'b'.repeat(64) },
      daemonVersion: null,
    },
  });
}

/** Runs a script with stub commands first on PATH; `parentArgv0` names the process that starts it. */
function runWithStubs(script: string, stubs: Record<string, string>, parentArgv0 = 'session') {
  const dir = mkdtempSync(path.join(tmpdir(), 'opfield-bootstrap-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  }
  const file = path.join(dir, 'wait.sh');
  writeFileSync(file, `set -eu\n${script}\necho DONE\n`);
  // exec -a gives the parent shell the given argv[0], as cloud-init's process is visible to its user data.
  const result = spawnSync('bash', ['-c', `exec -a ${parentArgv0} bash -c 'bash "$0"; exit $?' ${file}`], {
    env: { PATH: `${bin}:${process.env.PATH}`, STATE: dir },
    encoding: 'utf8',
    timeout: 20_000,
  });
  return { ...result, dir };
}

const noPackageRuns = { pidof: 'exit 1', pgrep: 'exit 1' };
const cloudInitStub = (statusExit: number) =>
  `[ "$1 $2" = "status --wait" ] && { touch "$STATE/waited"; exit ${statusExit}; }`;

describe('bootstrap delivered as user data (DigitalOcean, Hetzner, HOSTKEY)', () => {
  it('never waits for cloud-init, which waits for its own user data, but still waits for package locks', () => {
    const script = userDataBootstrap();
    expect(script).not.toContain('cloud-init status');
    expect(script).toContain('pidof apt apt-get dpkg');
  });

  it('writes the installer result for Opfield to read and removes the install key only after the installer', () => {
    const script = userDataBootstrap();
    expect(script).toContain('report_install_result');
    const installer = script.indexOf('bash "$installer"');
    const removal = script.indexOf("grep -vF 'AAAAC3NzaC1lZDI1NTE5AAAAIGVSPDBP1vX6vQnTq0bKk5bG0r8b8VbWrr1J0cXPq3Fz'");
    expect(installer).toBeGreaterThan(0);
    expect(removal).toBeGreaterThan(installer);
    expect(script.slice(removal - 200, removal)).toContain("f='/root/.ssh/authorized_keys'");
  });
});

describe.skipIf(process.platform !== 'linux')('hostingBootWaitScript', () => {
  it('does not wait for cloud-init when cloud-init runs the script', () => {
    const run = runWithStubs(
      hostingBootWaitScript({ cloudInit: true }),
      {
        ...noPackageRuns,
        'cloud-init': cloudInitStub(0),
      },
      'cloud-init-modules-final'
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('DONE');
    expect(existsSync(path.join(run.dir, 'waited'))).toBe(false);
  });

  it('waits for cloud-init over SSH and goes on when it finished with errors, as after a failed first install', () => {
    const run = runWithStubs(hostingBootWaitScript({ cloudInit: true }), {
      ...noPackageRuns,
      'cloud-init': cloudInitStub(1),
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('DONE');
    expect(existsSync(path.join(run.dir, 'waited'))).toBe(true);
  });

  it('stops with exit 46 only when cloud-init did not finish in time', () => {
    const run = runWithStubs(hostingBootWaitScript({ cloudInit: true }), {
      ...noPackageRuns,
      'cloud-init': cloudInitStub(0),
      timeout: 'exit 124',
    });
    expect(run.status).toBe(46);
    expect(run.stderr).toContain('Cloud-init did not finish within 10 minutes');
  });
});

describe.skipIf(process.platform === 'win32')('installKeyRemovalScript', () => {
  it('removes only the install key under set -e, even when it was the only key', () => {
    for (const others of [[], ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOwner owner@laptop']]) {
      const home = mkdtempSync(path.join(tmpdir(), 'opfield-home-'));
      mkdirSync(path.join(home, '.ssh'));
      writeFileSync(path.join(home, '.ssh', 'authorized_keys'), [...others, installKey, ''].join('\n'));
      const run = spawnSync('bash', ['-c', `set -eu\n${installKeyRemovalScript(installKey, home)}\necho DONE`], {
        encoding: 'utf8',
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('DONE');
      const left = readFileSync(path.join(home, '.ssh', 'authorized_keys'), 'utf8');
      expect(left).not.toContain('AAAAC3NzaC1lZDI1NTE5AAAAIGVSPDBP1vX6vQnTq0bKk5bG0r8b8VbWrr1J0cXPq3Fz');
      for (const other of others) expect(left).toContain(other);
    }
  });
});

describe('cloudInitInstallVerdict', () => {
  const since = 1_000_000;
  const late = since + CLOUD_INIT_INSTALL_TIMEOUT_MS;
  const failed = `marker=${marker}\nexit=1\nERROR Docker could not be installed\n`;

  it('ends a failed installer at once with its own error, ignoring a result of another attempt', () => {
    expect(
      cloudInitInstallVerdict({ marker, installingSince: since, now: since + 60_000, content: failed, read: null })
    ).toMatchObject({
      code: 'HOSTING_INSTALL_FAILED',
      message: expect.stringContaining('Docker could not be installed'),
    });
    expect(
      cloudInitInstallVerdict({
        marker,
        installingSince: since,
        now: since + 60_000,
        content: failed.replace(marker, 'gw-00000000-0000-4000-8000-000000000000'),
        read: null,
      })
    ).toBeNull();
  });

  it('waits before the timeout, and after it while the installer still runs or nothing can be read', () => {
    const unreachable = { reachable: false as const, reason: 'Connection refused' };
    expect(
      cloudInitInstallVerdict({ marker, installingSince: since, now: late - 1, content: null, read: unreachable })
    ).toBeNull();
    expect(
      cloudInitInstallVerdict({
        marker,
        installingSince: since,
        now: late,
        content: null,
        read: { reachable: true, content: null, running: true },
      })
    ).toBeNull();
    expect(
      cloudInitInstallVerdict({ marker, installingSince: since, now: late, content: null, read: null })
    ).toBeNull();
  });

  it('after the timeout names what it found', () => {
    const verdict = (read: Parameters<typeof cloudInitInstallVerdict>[0]['read'], content: string | null = null) =>
      cloudInitInstallVerdict({ marker, installingSince: since, now: late, content, read })?.code;
    expect(verdict({ reachable: true, content: null, running: false })).toBe('HOSTING_INSTALL_NOT_STARTED');
    expect(verdict({ reachable: false, reason: 'Connection timed out' })).toBe('HOSTING_INSTALL_TIMEOUT');
    expect(verdict({ reachable: false, reason: 'Authentication failed', keyRefused: true })).toBe(
      'HOSTING_ENROLLMENT_TIMEOUT'
    );
    expect(verdict(null, `marker=${marker}\nexit=0\n`)).toBe('HOSTING_ENROLLMENT_TIMEOUT');
  });
});
