import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ControlPlaneServicesLauncher,
  type ControlPlaneServicesState,
  controlPlaneServicesActions,
  installationRedisPassword,
} from './control-plane-services-launcher.js';

function state(overrides: Partial<ControlPlaneServicesState> = {}): ControlPlaneServicesState {
  return {
    production: true,
    composeProject: 'opfield',
    appNetworks: ['opfield_default', 'opfield_relay'],
    registry: { id: 'registry-1', networks: ['opfield_default', 'opfield_relay'] },
    redisUrl: 'redis://:secret@redis:6379',
    redisRequirePass: 'secret',
    updateSettled: true,
    ...overrides,
  };
}

describe('control-plane services after an update', () => {
  it('does nothing once Redis asks for the password and the registry is on the relay network', () => {
    expect(controlPlaneServicesActions(state())).toEqual([]);
  });

  it('sets the password of the Redis URL on a Redis that has none once the update has settled', () => {
    expect(controlPlaneServicesActions(state({ redisRequirePass: '' }))).toEqual([
      { kind: 'redis-password', password: 'secret' },
    ]);
  });

  it('waits with the Redis password while an update may still roll back', () => {
    expect(controlPlaneServicesActions(state({ redisRequirePass: '', updateSettled: false }))).toEqual([]);
  });

  it('does not set a password when the URL has none, names another Redis, or the current one is unknown', () => {
    expect(controlPlaneServicesActions(state({ redisRequirePass: '', redisUrl: 'redis://redis:6379' }))).toEqual([]);
    expect(
      controlPlaneServicesActions(state({ redisRequirePass: '', redisUrl: 'redis://:secret@cache.example:6379' }))
    ).toEqual([]);
    expect(controlPlaneServicesActions(state({ redisRequirePass: null }))).toEqual([]);
  });

  it('connects the registry to the relay network the app is on, without waiting for the update', () => {
    expect(
      controlPlaneServicesActions(
        state({ registry: { id: 'registry-1', networks: ['opfield_default'] }, updateSettled: false })
      )
    ).toEqual([{ kind: 'connect-registry', container: 'registry-1', network: 'opfield_relay' }]);
  });

  it('leaves the registry alone when the app is not on a relay network', () => {
    expect(
      controlPlaneServicesActions(
        state({ appNetworks: ['opfield_default'], registry: { id: 'registry-1', networks: ['opfield_default'] } })
      )
    ).toEqual([]);
  });

  it('does nothing outside a production Compose installation', () => {
    expect(controlPlaneServicesActions(state({ production: false, redisRequirePass: '' }))).toEqual([]);
    expect(controlPlaneServicesActions(state({ composeProject: null, redisRequirePass: '' }))).toEqual([]);
  });

  it('recreates a Redis that runs without the password in its command once the update has settled', () => {
    const redisContainer = { id: 'redis-1', commandHasPassword: false, persistentData: true };
    expect(controlPlaneServicesActions(state({ redisContainer }))).toEqual([
      { kind: 'recreate-redis', container: 'redis-1' },
    ]);
    // A Redis without any password gets it at once and keeps it after the recreate.
    expect(controlPlaneServicesActions(state({ redisRequirePass: '', redisContainer }))).toEqual([
      { kind: 'redis-password', password: 'secret' },
      { kind: 'recreate-redis', container: 'redis-1' },
    ]);
  });

  it('leaves Redis running while an update may roll back, or when a recreate would not keep it as it is', () => {
    const redisContainer = { id: 'redis-1', commandHasPassword: false, persistentData: true };
    expect(controlPlaneServicesActions(state({ redisContainer, updateSettled: false }))).toEqual([]);
    // Its data is not on a volume: a recreate would empty it (and sign everyone out).
    expect(
      controlPlaneServicesActions(state({ redisContainer: { ...redisContainer, persistentData: false } }))
    ).toEqual([]);
    // Compose created it with the password already.
    expect(
      controlPlaneServicesActions(state({ redisContainer: { ...redisContainer, commandHasPassword: true } }))
    ).toEqual([]);
    // Another password than the app's, or one that could not be read.
    expect(controlPlaneServicesActions(state({ redisContainer, redisRequirePass: 'other' }))).toEqual([]);
    expect(controlPlaneServicesActions(state({ redisContainer, redisRequirePass: null }))).toEqual([]);
    // The app's URL has no password or names another Redis.
    expect(controlPlaneServicesActions(state({ redisContainer, redisUrl: 'redis://redis:6379' }))).toEqual([]);
    expect(
      controlPlaneServicesActions(state({ redisContainer, redisUrl: 'redis://:secret@cache.example:6379' }))
    ).toEqual([]);
  });

  it('reads the password only of the installation Redis', () => {
    expect(installationRedisPassword('redis://:p%40ss@redis:6379')).toBe('p@ss');
    expect(installationRedisPassword('redis://redis:6379')).toBe('');
    expect(installationRedisPassword('redis://:p@other:6379')).toBe('');
    expect(installationRedisPassword('not a url')).toBe('');
  });
});

describe('control-plane services launcher, Redis recreate', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function harness(options: { definitionHash: string; runningHash: string; underWay?: boolean }) {
    const composeRuns: string[][] = [];
    const redisCalls: string[][] = [];
    let redis = {
      Id: 'redis-old',
      Cmd: ['redis-server', '--appendonly', 'yes'],
      hash: options.runningHash,
    };
    const docker = {
      inspectSelf: async () => ({
        Config: {
          Labels: {
            'com.docker.compose.project': 'opfield',
            'com.docker.compose.project.working_dir': '/opt/opfield',
          },
        },
        NetworkSettings: { Networks: { opfield_default: {} } },
      }),
      listContainersByLabel: async (label: string) =>
        label.endsWith('=redis')
          ? [{ Id: redis.Id, State: 'running', Labels: { 'com.docker.compose.project': 'opfield' } }]
          : [],
      inspectContainerDetails: async (id: string) =>
        id === redis.Id
          ? {
              Id: redis.Id,
              Config: { Image: 'redis', Cmd: redis.Cmd, Labels: { 'com.docker.compose.config-hash': redis.hash } },
              Mounts: [{ Type: 'volume', Name: 'opfield_redis_data', Destination: '/data' }],
              State: { Status: 'running', Running: true },
            }
          : null,
      imageExists: async () => true,
      pullImageRef: async () => undefined,
      runOneShot: async (config: { Cmd: string[] }) => {
        const args = config.Cmd.slice(config.Cmd.lastIndexOf('-f') + 2);
        composeRuns.push(args);
        if (args[0] === 'config' && args[1] === '--hash')
          return { exitCode: 0, output: `redis ${options.definitionHash}\n` };
        if (args[0] === 'up') {
          redis = {
            Id: 'redis-new',
            Cmd: ['redis-server', '--appendonly', 'yes', '--requirepass', 'secret'],
            hash: options.definitionHash,
          };
        }
        return { exitCode: 0, output: '' };
      },
    };
    const launcher = new ControlPlaneServicesLauncher({
      docker: docker as never,
      env: { NODE_ENV: 'production', REDIS_URL: 'redis://:secret@redis:6379' } as never,
      redis: {
        call: async (...args: string[]) => {
          redisCalls.push(args);
          return args[0] === 'CONFIG' && args[1] === 'GET' ? ['requirepass', 'secret'] : 'OK';
        },
      } as never,
      updateUnderWay: async () => options.underWay ?? false,
    });
    return { launcher, composeRuns, redisCalls };
  }

  it('recreates Redis from the Compose file once, keeping its volume, after the update has settled', async () => {
    vi.useFakeTimers();
    const { launcher, composeRuns } = harness({ definitionHash: 'aaa', runningHash: 'bbb' });
    await launcher.check();
    expect(composeRuns).toEqual([]);

    vi.setSystemTime(Date.now() + 3 * 60_000);
    await launcher.check();
    await launcher.check();

    expect(composeRuns).toEqual([
      ['config', '--hash', 'redis'],
      ['config', '--quiet'],
      ['up', '-d', '--no-deps', '--force-recreate', 'redis'],
    ]);
  });

  it('leaves a Redis alone that already runs its Compose definition, or while an update is under way', async () => {
    vi.useFakeTimers();
    const same = harness({ definitionHash: 'aaa', runningHash: 'aaa' });
    const underWay = harness({ definitionHash: 'aaa', runningHash: 'bbb', underWay: true });
    vi.setSystemTime(Date.now() + 3 * 60_000);

    await same.launcher.check();
    await same.launcher.check();
    await underWay.launcher.check();

    expect(same.composeRuns).toEqual([['config', '--hash', 'redis']]);
    expect(underWay.composeRuns).toEqual([]);
  });
});
