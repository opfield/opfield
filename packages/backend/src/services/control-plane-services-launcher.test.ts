import { describe, expect, it } from 'vitest';
import {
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

  it('reads the password only of the installation Redis', () => {
    expect(installationRedisPassword('redis://:p%40ss@redis:6379')).toBe('p@ss');
    expect(installationRedisPassword('redis://redis:6379')).toBe('');
    expect(installationRedisPassword('redis://:p@other:6379')).toBe('');
    expect(installationRedisPassword('not a url')).toBe('');
  });
});
