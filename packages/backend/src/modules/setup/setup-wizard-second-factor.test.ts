import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { permissionGroups } from '@/db/schema/index.js';
import type { LoggingRuntimeService } from '@/modules/logging/logging-runtime.service.js';
import { type SetupApplyInput, type SetupSignInOption, SetupWizardService } from './setup-wizard.service.js';

/** A wizard whose steps around the administrators' group rule are stubbed; records the group updates. */
function wizard() {
  const set = vi.fn((_values: Record<string, unknown>) => ({ where: vi.fn().mockResolvedValue(undefined) }));
  const update = vi.fn((_table: unknown) => ({ set }));
  const db = { update };
  const snapshot = { snapshotConfig: vi.fn().mockResolvedValue(null), getConfig: vi.fn().mockResolvedValue({}) };
  const service = new SetupWizardService(
    db as never,
    {} as never,
    {} as never,
    snapshot as never,
    snapshot as never,
    snapshot as never,
    snapshot as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never
  );
  // The administrator exists already (created by an earlier attempt), so apply creates none.
  vi.spyOn(service as any, 'validateApply').mockResolvedValue(true);
  vi.spyOn(service as any, 'setPhase').mockResolvedValue(undefined);
  vi.spyOn(service, 'configureGeneral').mockResolvedValue({} as never);
  vi.spyOn(service, 'configureAuth').mockResolvedValue({} as never);
  const loggingRuntime = {
    snapshot: vi.fn().mockResolvedValue({ mode: 'disabled' }),
    update: vi.fn(),
  } as unknown as LoggingRuntimeService;
  return { service, update, set, loggingRuntime };
}

function applyInput(option: SetupSignInOption): SetupApplyInput {
  return {
    publicUrl: 'https://opfield.example.com',
    network: { grpcPublicTarget: 'opfield.example.com:443', grpcLocalIp: '' },
    auth: {
      option,
      methods: { oidc: option !== 'password_totp', password: option === 'password_totp', emailOtp: false },
    },
    logging: { mode: 'disabled' } as SetupApplyInput['logging'],
  };
}

describe('setup: second factor for the administrators group', () => {
  it('requires a second factor of system administrators who sign in with the Opfield account', async () => {
    const { service, update, set, loggingRuntime } = wizard();

    await service.apply(applyInput('opfield_account'), loggingRuntime);

    expect(update).toHaveBeenCalledWith(permissionGroups);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ require2fa: true }));
  });

  it('keeps requiring it with a password and an authenticator app', async () => {
    const { service, set, loggingRuntime } = wizard();

    await service.apply(applyInput('password_totp'), loggingRuntime);

    expect(set).toHaveBeenCalledWith(expect.objectContaining({ require2fa: true }));
  });

  it('leaves the group as it is with the customer OIDC provider', async () => {
    const { service, update, loggingRuntime } = wizard();

    await service.apply(applyInput('oidc'), loggingRuntime);

    expect(update).not.toHaveBeenCalled();
  });
});
