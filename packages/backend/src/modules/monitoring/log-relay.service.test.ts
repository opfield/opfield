import { afterEach, describe, expect, it } from 'vitest';
import {
  getNginxLogHistory,
  logRelay,
  type RelayedLogEntry,
  resetNginxLogHistoryForTest,
} from './log-relay.service.js';

const HOST = 'host-1';
const entry = (index: number): RelayedLogEntry => ({
  nodeId: 'node-1',
  hostId: HOST,
  timestamp: `t${index}`,
  remoteAddr: '192.0.2.1',
  method: 'GET',
  path: `/${index}`,
  status: 200,
  bodyBytesSent: '1',
  raw: `GET /${index}`,
  logType: 'access',
  level: '',
});

describe('nginx log history', () => {
  afterEach(() => resetNginxLogHistoryForTest());

  it('keeps one copy of an entry that is relayed twice', () => {
    logRelay.emit('log', entry(1));
    logRelay.emit('log', entry(1));
    logRelay.emit('log', entry(2));
    expect(getNginxLogHistory(HOST).map((item) => item.path)).toEqual(['/1', '/2']);
  });

  it('keeps the newest 300 entries and takes an entry again once it left the buffer', () => {
    for (let index = 0; index < 1000; index += 1) logRelay.emit('log', entry(index));
    const history = getNginxLogHistory(HOST);
    expect(history).toHaveLength(300);
    expect(history[0]!.path).toBe('/700');
    logRelay.emit('log', entry(999));
    expect(getNginxLogHistory(HOST)).toHaveLength(300);
    logRelay.emit('log', entry(0));
    expect(getNginxLogHistory(HOST).at(-1)!.path).toBe('/0');
  });
});
