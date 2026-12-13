import { describe, expect, it } from 'vitest';
import type { DaemonMessage } from '../generated/types.js';
import {
  createDaemonMessageGate,
  DAEMON_LOG_ENTRY_MAX_WEIGHT,
  DAEMON_MESSAGE_BOUNDS,
  DOCKER_BUILD_LOG_RATE,
  HEALTH_REPORT_MAX_WEIGHT,
  REPORT_LARGE_LIST_MAX_ITEMS,
  REPORT_LIST_MAX_ITEMS,
  REPORT_MAX_WEIGHT,
  REPORT_STRING_MAX_CHARS,
} from './daemon-message-bounds.js';

const message = (value: Record<string, unknown>) => value as unknown as DaemonMessage;
const acceptorView = (slot: number) => ({
  policyId: `policy-${slot}`,
  slot,
  state: 'committed',
  holderId: 'node-1',
  reservedFor: '',
  epoch: '1',
  manifestVersion: '1',
  gateOpen: true,
});

describe('daemon message bounds', () => {
  it('cuts the lists and strings of a health report to their caps', () => {
    const gate = createDaemonMessageGate();
    const verdict = gate(
      message({
        healthReport: {
          containerStats: Array.from({ length: 10_000 }, (_, index) => ({ containerId: `c${index}` })),
          localIpAddresses: Array.from({ length: 5000 }, () => '192.0.2.1'),
          nginxServiceProblem: 'x'.repeat(100_000),
        },
      })
    );
    expect(verdict.accepted).toBe(true);
    const report = (verdict as { message: DaemonMessage }).message.healthReport as unknown as {
      containerStats: unknown[];
      localIpAddresses: unknown[];
      nginxServiceProblem: string;
    };
    expect(report.containerStats).toHaveLength(REPORT_LARGE_LIST_MAX_ITEMS);
    expect(report.localIpAddresses).toHaveLength(REPORT_LIST_MAX_ITEMS);
    expect(report.nginxServiceProblem).toHaveLength(REPORT_STRING_MAX_CHARS);
  });

  it('drops a health report over its weight', () => {
    const gate = createDaemonMessageGate();
    expect(gate(message({ healthReport: { nginxVersion: 'x'.repeat(HEALTH_REPORT_MAX_WEIGHT + 1) } }))).toEqual({
      accepted: false,
      kind: 'healthReport',
      reason: 'too_large',
    });
  });

  it('drops a daemon log entry over its size and relays a small one', () => {
    const gate = createDaemonMessageGate();
    const entry = (size: number) => message({ daemonLog: { level: 'info', message: 'x'.repeat(size), fields: {} } });
    expect(gate(entry(DAEMON_LOG_ENTRY_MAX_WEIGHT + 1)).accepted).toBe(false);
    expect(gate(entry(100)).accepted).toBe(true);
  });

  it('refuses a relay runtime report with 10^5 acceptor views or a 10 MB feature list', () => {
    const gate = createDaemonMessageGate();
    const views = Array.from({ length: 100_000 }, (_, slot) => acceptorView(slot));
    expect(gate(message({ relayRuntimeStatus: { availabilityLease: { acceptor: views } } })).accepted).toBe(false);
    const features = Array.from({ length: 100_000 }, () => 'f'.repeat(100));
    expect(gate(message({ relayRuntimeStatus: { capabilities: features } })).accepted).toBe(false);
  });

  it('cuts the acceptor views and features of a relay runtime report that fits its weight', () => {
    const gate = createDaemonMessageGate();
    const runtime = {
      capabilities: Array.from({ length: 5000 }, (_, index) => `feature-${index}`),
      assignmentTunnels: Array.from({ length: 5000 }, (_, index) => ({ endpointId: `e${index}` })),
      availabilityLease: { acceptor: Array.from({ length: 5000 }, (_, slot) => acceptorView(slot)) },
    };
    expect(gate(message({ relayRuntimeStatus: runtime })).accepted).toBe(true);
    expect(runtime.capabilities).toHaveLength(REPORT_LIST_MAX_ITEMS);
    expect(runtime.assignmentTunnels).toHaveLength(REPORT_LARGE_LIST_MAX_ITEMS);
    expect(runtime.availabilityLease.acceptor).toHaveLength(REPORT_LARGE_LIST_MAX_ITEMS);
  });

  it('takes reports of one kind at its rate per stream', () => {
    let now = 0;
    const gate = createDaemonMessageGate(undefined, () => now);
    const { burst, perSecond } = DAEMON_MESSAGE_BOUNDS.relayRuntimeStatus;
    const accepted = () =>
      Array.from({ length: 1000 }, () => gate(message({ relayRuntimeStatus: { state: 'ready' } }))).filter(
        (verdict) => verdict.accepted
      ).length;
    // Every accepted report is a database write: a flood opens at most the burst of them.
    expect(accepted()).toBe(burst);
    now += 1000;
    expect(accepted()).toBe(perSecond);
    // Another kind has its own bucket.
    expect(gate(message({ healthReport: { nginxRunning: true } })).accepted).toBe(true);
  });

  it('keeps build heartbeats and status changes when build log chunks exceed their rate', () => {
    const gate = createDaemonMessageGate(undefined, () => 0);
    const event = (status: string) =>
      message({ dockerBuildEvent: { buildId: 'b1', status, logChunk: Buffer.alloc(100) } });
    const logs = Array.from({ length: 1000 }, () => gate(event('log'))).filter((verdict) => verdict.accepted).length;
    expect(logs).toBe(DOCKER_BUILD_LOG_RATE.burst);
    // The log bucket is empty; what keeps the build's lease still passes.
    for (const status of ['heartbeat', 'running', 'heartbeat', 'pushing', 'succeeded']) {
      expect(gate(event(status)).accepted).toBe(true);
    }
    expect(gate(event('log')).accepted).toBe(false);
  });

  it('leaves command results and exec output to the receive limit of the stream', () => {
    const gate = createDaemonMessageGate();
    const detail = 'x'.repeat(REPORT_MAX_WEIGHT * 2);
    const verdict = gate(message({ commandResult: { commandId: 'c1', success: true, detail } }));
    expect(verdict.accepted).toBe(true);
    expect((verdict as { message: DaemonMessage }).message.commandResult?.detail).toHaveLength(detail.length);
  });
});
