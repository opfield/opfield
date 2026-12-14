import { describe, expect, it } from 'vitest';
import {
  containerEnvChangeRequiredScopes,
  containerUpdateChangesImage,
  containerUpdateRequiredScopes,
  deploymentDeployRequiredScopes,
  deploymentUpdateRequiredScopes,
  envChangeRequiredScopes,
} from './docker-container-scope-requirements.js';

describe('container update scopes', () => {
  it('treats a new tag like a recreate with a new image: edit, environment and secrets, which also cover the pull', () => {
    expect(containerUpdateRequiredScopes({ tag: 'attacker-build' })).toEqual([
      'docker:containers:edit',
      'docker:containers:environment',
      'docker:containers:secrets',
    ]);
    expect(containerUpdateChangesImage({ tag: 'attacker-build' })).toBe(true);
  });

  it('keeps an env-only update on environment, as the env route, and a plain redeploy on edit', () => {
    expect(containerUpdateRequiredScopes({ env: { MODE: 'debug' } })).toEqual(['docker:containers:environment']);
    expect(containerUpdateRequiredScopes({ tag: '' })).toEqual(['docker:containers:edit']);
    expect(containerUpdateChangesImage({ tag: '' })).toBe(false);
  });
});

describe('environment change scopes', () => {
  it('needs console to set a loader or interpreter variable to a new value', () => {
    for (const key of ['LD_PRELOAD', 'NODE_OPTIONS', 'BASH_ENV', 'PYTHONPATH', 'BASH_FUNC_x%%']) {
      expect(envChangeRequiredScopes({}, { env: { [key]: 'value' } }, { hostBinds: false })).toEqual([
        'docker:containers:console',
      ]);
    }
    expect(
      envChangeRequiredScopes({ NODE_OPTIONS: 'a' }, { env: { NODE_OPTIONS: 'b' } }, { hostBinds: false })
    ).toEqual(['docker:containers:console']);
  });

  it('needs nothing more to save back an unchanged loader variable, remove one, or set ordinary keys', () => {
    expect(
      envChangeRequiredScopes(
        { LD_PRELOAD: '/lib/x.so', MODE: 'a' },
        { env: { LD_PRELOAD: '/lib/x.so', MODE: 'b' } },
        { hostBinds: false }
      )
    ).toEqual([]);
    expect(
      envChangeRequiredScopes({ LD_PRELOAD: '/lib/x.so' }, { removeEnv: ['LD_PRELOAD'] }, { hostBinds: false })
    ).toEqual([]);
  });

  it('needs mounts for any change on a workload with host bind mounts', () => {
    expect(envChangeRequiredScopes({}, { env: { MODE: 'debug' } }, { hostBinds: true })).toEqual([
      'docker:containers:mounts',
    ]);
    expect(envChangeRequiredScopes({ MODE: 'a' }, { removeEnv: ['MODE'] }, { hostBinds: true })).toEqual([
      'docker:containers:mounts',
    ]);
    expect(envChangeRequiredScopes({ MODE: 'a' }, { env: { MODE: 'a' } }, { hostBinds: true })).toEqual([]);
  });

  it('reads the container env and binds to refuse a loader variable on a bind-mounted container', async () => {
    const reader = {
      getContainerEnv: async () => ['MODE=a', 'PATH=/usr/bin'],
      inspectContainer: async () => ({ HostConfig: { Binds: ['/srv/data:/data'] }, Mounts: [] }),
    };
    await expect(
      containerEnvChangeRequiredScopes(reader, 'node', 'container', { env: { LD_PRELOAD: '/data/x.so' } })
    ).resolves.toEqual(['docker:containers:console', 'docker:containers:mounts']);
    await expect(containerEnvChangeRequiredScopes(reader, 'node', 'container', {})).resolves.toEqual([]);
  });

  it('adds the same scopes to deployment updates and deploys that replace the env', () => {
    const saved = {
      desiredConfig: { image: 'nginx:1', env: { MODE: 'a' }, mounts: [{ hostPath: '/srv', target: '/srv' }] },
    };
    expect(
      deploymentUpdateRequiredScopes(
        { desiredConfig: { env: { MODE: 'a', NODE_OPTIONS: '--require /srv/x.js' } } },
        saved
      )
    ).toEqual(['docker:containers:environment', 'docker:containers:console', 'docker:containers:mounts']);
    expect(deploymentDeployRequiredScopes({ env: { MODE: 'b' } }, saved)).toEqual([
      'docker:containers:environment',
      'docker:containers:mounts',
    ]);
    expect(deploymentDeployRequiredScopes({ env: { MODE: 'a' } }, { desiredConfig: { env: { MODE: 'a' } } })).toEqual([
      'docker:containers:environment',
    ]);
  });
});
