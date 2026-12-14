import { describe, expect, it, vi } from 'vitest';
import { AppVariablesService } from './app-variables.service.js';

const NODE = '11111111-1111-4111-8111-111111111111';
const DEPLOYMENT = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const APP = 'app-1';
const ENV = 'env-1';

const sealed = (value: string) => JSON.stringify({ encryptedKey: value, encryptedDek: 'dek' });

/** An environment with NODE_OPTIONS as a variable, LD_PRELOAD as a secret, and one workload of each kind. */
function environment() {
  const rows = [
    { key: 'NODE_OPTIONS', encryptedValue: sealed('--max-old-space-size=512'), secret: false, updatedAt: new Date() },
    { key: 'LD_PRELOAD', encryptedValue: sealed('/lib/approved.so'), secret: true, updatedAt: new Date() },
  ];
  const tx = {
    delete: vi.fn(() => ({ where: vi.fn(async () => undefined) })),
    insert: vi.fn(() => ({ values: () => ({ onConflictDoUpdate: vi.fn(async () => undefined) }) })),
  };
  const db = {
    select: () => ({ from: () => ({ where: () => ({ orderBy: async () => rows }) }) }),
    transaction: vi.fn(async (fn: (value: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const apps = {
    resolveVisible: vi.fn(async () => ({ app: { id: APP, name: 'shop' } })),
    getEnvironment: vi.fn(async () => ({ id: ENV, name: 'production' })),
    publish: vi.fn(),
  };
  const layer = {
    workloadMembers: vi.fn(async () => [
      { type: 'container', id: 'web', name: 'web', nodeId: NODE, nodeIds: [NODE], scopeResourceId: 'web-resource' },
      { type: 'deployment', id: DEPLOYMENT, name: 'api', nodeId: NODE, nodeIds: [NODE], scopeResourceId: DEPLOYMENT },
      { type: 'compose', id: PROJECT, name: 'stack', nodeId: NODE, nodeIds: [NODE], scopeResourceId: PROJECT },
    ]),
    resolveLayer: vi.fn(async () => ({ digest: 'digest' })),
    pendingWorkloads: vi.fn(async () => []),
  };
  const crypto = {
    encryptString: (value: string) => ({ encryptedKey: value, encryptedDek: 'dek' }),
    decryptString: (value: { encryptedKey: string }) => value.encryptedKey,
  };
  const service = new AppVariablesService(
    db as never,
    { log: vi.fn(async () => undefined) } as never,
    crypto as never,
    apps as never,
    layer as never
  );
  return { service, db };
}

const manager = (extra: string[] = []) => ({ userId: 'user-1', scopes: ['apps:env:manage', ...extra] });
const everyWorkload = [
  `docker:containers:console:${NODE}/web-resource`,
  `docker:containers:console:${NODE}/${DEPLOYMENT}`,
  `docker:compose:manage:${NODE}/${PROJECT}`,
];

describe('app environment values that alter what its workloads run', () => {
  it('refuses a new loader or interpreter variable value without console on every workload', async () => {
    const { service, db } = environment();

    await expect(
      service.setVariables(manager(), APP, ENV, [{ key: 'NODE_OPTIONS', value: '--require /tmp/x.js' }])
    ).rejects.toMatchObject({ statusCode: 403, code: 'APP_VARIABLE_CONSOLE_REQUIRED' });
    await expect(service.patchSecrets(manager(), APP, ENV, { set: { PYTHONPATH: '/tmp/lib' } })).rejects.toMatchObject({
      statusCode: 403,
      code: 'APP_VARIABLE_CONSOLE_REQUIRED',
    });
    // Console on two of the three workloads is not enough.
    await expect(
      service.patchSecrets(manager(everyWorkload.slice(0, 2)), APP, ENV, { set: { LD_PRELOAD: '/tmp/x.so' } })
    ).rejects.toMatchObject({ statusCode: 403, code: 'APP_VARIABLE_CONSOLE_REQUIRED' });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('needs nothing more to keep a value, remove one or set ordinary keys', async () => {
    const { service, db } = environment();

    await service.setVariables(manager(), APP, ENV, [
      { key: 'NODE_OPTIONS', value: '--max-old-space-size=512' },
      { key: 'MODE', value: 'production' },
    ]);
    await service.patchSecrets(manager(), APP, ENV, { delete: ['LD_PRELOAD'], set: { API_KEY: 'k' } });
    expect(db.transaction).toHaveBeenCalledTimes(2);
  });

  it('allows a new loader variable value with console on every workload', async () => {
    const { service, db } = environment();

    await service.setVariables(manager(everyWorkload), APP, ENV, [
      { key: 'NODE_OPTIONS', value: '--require /srv/a.js' },
    ]);
    expect(db.transaction).toHaveBeenCalledOnce();
  });
});
