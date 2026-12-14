import { describe, expect, it, vi } from 'vitest';
import { RelayPoolService } from './relay-pool.service.js';

const nodeId = '22222222-2222-4222-8222-222222222222';

/** A connected remote relay a Relay Pool update drained, which an operator may have drained before. */
function updatedRelay(operatorDrainedAt: Date | null) {
  const drainForcedAt = operatorDrainedAt ? new Date(operatorDrainedAt.getTime() + 60_000) : null;
  const drainDeadlineAt = operatorDrainedAt ? new Date(operatorDrainedAt.getTime() + 30_000) : null;
  const instance = {
    id: 'relay-1',
    poolId: 'system',
    kind: 'remote',
    nodeId,
    state: 'draining',
    manualDrainStartedAt: operatorDrainedAt,
    drainForcedAt,
    drainDeadlineAt,
    health: { admissionState: 'draining' },
  };
  const persisted: Array<Record<string, unknown>> = [];
  const db = {
    select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [instance] }) }) })),
    update: vi.fn(() => ({
      set: (values: Record<string, unknown>) => {
        persisted.push(values);
        return { where: async () => undefined };
      },
    })),
  };
  const policy = {
    isRemoteInstanceConnected: vi.fn(() => true),
    setRemoteInstanceDrain: vi.fn(async () => undefined),
    reconcileAndSync: vi.fn(async () => undefined),
  };
  const audit = { log: vi.fn(async () => undefined) };
  const events = { publish: vi.fn() };
  const service = new RelayPoolService(db as never, policy as never, events as never, audit as never, {} as never);
  vi.spyOn(service as unknown as { evacuateInstance(id: string): Promise<void> }, 'evacuateInstance').mockResolvedValue(
    undefined
  );
  return { service, policy, persisted, drainForcedAt, drainDeadlineAt };
}

describe('Relay Pool update giving back its drain', () => {
  it('keeps the drain of a relay an operator drained before the update', async () => {
    const operatorDrainedAt = new Date(Date.now() - 10 * 60_000);
    const { service, policy, persisted, drainForcedAt, drainDeadlineAt } = updatedRelay(operatorDrainedAt);

    // What the update run calls once the relay runs the target (RelayPoolUpdateRuntime.drainInstance).
    await service.drainInstance('relay-1', 'admin-1', false, { manual: false });

    expect(policy.setRemoteInstanceDrain).toHaveBeenCalledWith(nodeId, true);
    expect(policy.setRemoteInstanceDrain).not.toHaveBeenCalledWith(nodeId, false);
    expect(persisted).toEqual([
      expect.objectContaining({
        state: 'draining',
        manualDrainStartedAt: operatorDrainedAt,
        drainForcedAt,
        drainDeadlineAt,
      }),
    ]);
  });

  it('resumes a relay only the update drained', async () => {
    const { service, policy, persisted } = updatedRelay(null);

    await service.drainInstance('relay-1', 'admin-1', false, { manual: false });

    expect(policy.setRemoteInstanceDrain).toHaveBeenCalledWith(nodeId, false);
    expect(persisted).toEqual([
      expect.objectContaining({ state: 'ready', manualDrainStartedAt: null, drainForcedAt: null }),
    ]);
  });
});
