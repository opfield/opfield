import { createPublicKey, sign, verify } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DrizzleClient } from '@/db/client.js';
import { disposableDatabase, migrateDatabase } from '@/db/migration-database.test-helpers.js';
import * as schema from '@/db/schema/index.js';
import type { AvailabilityLeaseReport, OpfieldCommand } from '@/grpc/generated/types.js';
import { AvailabilityLeaseService } from './availability-lease.service.js';
import {
  goldenId as id,
  identityOf,
  KEY_ID,
  LOCAL_RELAY,
  NEXT_KEY_ID,
  NGINX,
  NODES,
  POLICY,
  REMOTE_RELAY,
  seededEd25519,
  seedGoldenDatabase,
  T0,
} from './availability-lease-golden.fixture.js';
import { AvailabilityLeaseCluster } from './lease-cluster.js';
import {
  decodeLeaseSignedBlock,
  encodeLeaseKeyRotation,
  encodeLeaseSignedBlock,
  leaseBlockMessage,
} from './lease-codec.js';
import {
  LEASE_SIGNER_OUT_OF_VERIFICATION,
  LEASE_SIGNER_UNTRUSTED,
  observeLeaseSigning,
} from './lease-signer-alerts.js';
import { loadLeaseCluster } from './lease-store.js';

const url = process.env.OPFIELD_MIGRATION_TEST_DATABASE_URL;

vi.setConfig({ testTimeout: 300_000 });

/**
 * Opt-in (OPFIELD_MIGRATION_TEST_DATABASE_URL). A lease policy whose voters never report the active policy key keeps
 * its manifest signed by the previous key through the overlap; once that key leaves verification the manifest is
 * signed again by the active key, and a daemon that never held the previous key can verify what it is sent.
 */
describe.skipIf(!url)('availability lease manifests after the signing key left verification', () => {
  let database: Awaited<ReturnType<typeof disposableDatabase>>;
  let pool: pg.Pool;
  let db: DrizzleClient;
  let service: AvailabilityLeaseService;
  const policyKey = seededEd25519(7);
  const nextKey = seededEd25519(9);
  const signers = new Map([
    [KEY_ID, policyKey],
    [NEXT_KEY_ID, nextKey],
  ]);
  const signPayload = async (payload: Buffer, signer?: string) => {
    const key = signers.get(signer ?? '');
    if (!key) throw new Error(`unexpected signer ${signer}`);
    return { signingKeyId: signer!, signature: sign(null, payload, key.privateKey) };
  };
  const FRESH = id(29);
  const sent: Array<{ nodeId: string; command: Partial<OpfieldCommand> }> = [];
  const connected = [...NODES.map((nodeId) => ({ nodeId, type: 'docker' })), { nodeId: NGINX, type: 'nginx' }].map(
    ({ nodeId, type }) => ({
      nodeId,
      connectionId: `c-${nodeId}`,
      type,
      capabilities: new Set(['availability_lease_v2']),
      connectedAt: new Date(T0 - 3_600_000),
    })
  );
  const registry = {
    getNode: (nodeId: string) => connected.find((node) => node.nodeId === nodeId),
    getAllNodes: () => connected,
    hasCapability: (nodeId: string, capability: string) =>
      connected.find((node) => node.nodeId === nodeId)?.capabilities.has(capability) ?? false,
    sendCommand: vi.fn(async (nodeId: string, command: Partial<OpfieldCommand>) => {
      sent.push({ nodeId, command });
      return { commandId: 'c', success: true, error: '', detail: '', data: Buffer.alloc(0) };
    }),
  };
  const q = (text: string, values: unknown[] = []) => pool.query(text, values);
  let now = T0;
  const advance = (ms: number) => {
    now += ms;
    vi.setSystemTime(now);
  };
  const report = (memberId: string, extra: Partial<AvailabilityLeaseReport> = {}): AvailabilityLeaseReport => ({
    memberId,
    identityPublicKey: identityOf(memberId),
    incarnation: '1',
    epoch: '0',
    trustedPolicyKeyIds: [KEY_ID],
    manifests: [],
    held: [],
    acceptor: [],
    acceptorAbstaining: false,
    watchdogReady: true,
    events: [],
    leaseRevision: '0',
    ...extra,
  });
  const ackAll = async () => {
    for (const nodeId of NODES) await service.ingestDaemonReport(nodeId, 'docker', report(nodeId));
    for (const relayId of [LOCAL_RELAY, REMOTE_RELAY]) await service.ingestRelayReport(relayId, report(relayId));
  };
  const holding = (nodeId: string) =>
    report(nodeId, {
      epoch: '1',
      held: [
        {
          policyId: POLICY,
          slot: 0,
          role: 'holding',
          ballot: { round: '3', incarnation: '1', proposerId: nodeId },
          epoch: '1',
          manifestVersion: '1',
          placementId: '',
          placementGeneration: '1',
        },
      ],
    });
  const state = async () => {
    const { rows } = await q(
      'select manifest_block, manifest_version from docker_availability_lease_state where policy_id = $1',
      [POLICY]
    );
    return { block: rows[0].manifest_block as string, version: Number(rows[0].manifest_version) };
  };
  const observedStates = async (view: Awaited<ReturnType<AvailabilityLeaseService['getSigningView']>>) => {
    const observeStatefulEvent = vi.fn(async (..._args: unknown[]) => {});
    await observeLeaseSigning({ observeStatefulEvent }, view);
    return observeStatefulEvent.mock.calls.map((call) => call[1]);
  };
  const verifies = (encoded: Buffer, publicKey: Buffer) => {
    const block = decodeLeaseSignedBlock(encoded);
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: publicKey.toString('base64url') },
      format: 'jwk',
    });
    return verify(null, leaseBlockMessage(block.kind, block.payload), key, block.signature);
  };

  beforeAll(async () => {
    database = await disposableDatabase(url!, 'lease_retired_signer');
    pool = database.pool;
    await migrateDatabase(pool);
    db = drizzle(pool, { schema }) as unknown as DrizzleClient;
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
    await seedGoldenDatabase(q, policyKey.publicKey);
    service = new AvailabilityLeaseService(
      db,
      registry as never,
      { log: vi.fn(async () => true) },
      { publish: vi.fn() } as never,
      { signPayload }
    );
    service.attachController({
      leaseModeSupported: () => true,
      leaseModeChanged: async () => {},
      leaseHolderChanged: async () => {},
    });
    await service.reconcile();
    await ackAll();
    await service.reconcile();
    advance(121_000);
    await service.reconcile();
    advance(1_000);
    await service.ingestDaemonReport(NODES[0], 'docker', holding(NODES[0]));
    await service.reconcile();
    advance(25_000);
    await service.reconcile();
    expect((await service.getPolicyLease(POLICY)).mode).toBe('lease');
  }, 300_000);

  afterAll(async () => {
    vi.useRealTimers();
    await database?.drop();
  }, 60_000);

  it('keeps the previous signer while it is still in verification and the voters do not trust the active key', async () => {
    advance(1_000);
    // A key before the current signer that no participant holds any more: its link reaches nobody new.
    await q(
      `insert into availability_lease_key_rotations (key_id, previous_key_id, public_key, public_key_fingerprint,
         signature, created_at) values ($1, $2, $3, 'sha256:old', $4, $5)`,
      [
        KEY_ID,
        id(3),
        policyKey.publicKey.toString('base64'),
        Buffer.alloc(64).toString('base64'),
        new Date(T0 - 86_400_000),
      ]
    );
    await q(`update relay_policy_signing_keys set status = 'verification_only', verify_until = $2 where key_id = $1`, [
      KEY_ID,
      new Date(now + 1_800_000),
    ]);
    await q(
      `insert into relay_policy_signing_keys (key_id, public_key, public_key_fingerprint, encrypted_private_key,
         encrypted_dek, status, activated_at, created_at) values ($1, $2, 'sha256:next', 'held', 'held', 'active', $3, $3)`,
      [NEXT_KEY_ID, nextKey.publicKey.toString('base64'), new Date(T0 - 3_600_000)]
    );
    await service.reconcile();
    expect((await loadLeaseCluster(db))?.signingKeyId).toBe(KEY_ID);
    expect(decodeLeaseSignedBlock(Buffer.from((await state()).block, 'base64')).signingKeyId).toBe(KEY_ID);
    // In verification and trusted by every member that reports: nothing to alert on.
    const overlap = await service.getSigningView();
    expect(overlap).toMatchObject({ signingKeyId: KEY_ID, signingKeyStatus: 'verification_only', healthy: true });
    expect(await observedStates(overlap)).toEqual(['ok', 'ok']);
  });

  it('signs the unchanged manifest again with the active key once the previous one left verification', async () => {
    const before = await state();
    advance(1_000);
    await q(`update relay_policy_signing_keys set status = 'retired', retired_at = $2 where key_id = $1`, [
      KEY_ID,
      new Date(now),
    ]);
    connected.push({
      nodeId: FRESH,
      connectionId: `c-${FRESH}`,
      type: 'docker',
      capabilities: new Set(['availability_lease_v2']),
      connectedAt: new Date(now),
    });
    await q(
      `insert into nodes (id, type, hostname, slug, status, host_identity_id, capabilities, last_seen_at)
       values ($1, 'docker', 'retired-signer-fresh', 'retired-signer-fresh', 'online', $2, $3, $4)`,
      [FRESH, id(69), JSON.stringify({ capabilities: ['availability_lease_v2'] }), new Date(now)]
    );
    await service.ingestDaemonReport(FRESH, 'docker', report(FRESH, { trustedPolicyKeyIds: [NEXT_KEY_ID] }));

    // The state before this release's first reconcile: the read and both alerts show it.
    const stuck = await service.getSigningView();
    expect(stuck).toMatchObject({
      signingKeyId: KEY_ID,
      signingKeyStatus: 'retired',
      signingKeyInVerification: false,
      untrustingMemberIds: [FRESH],
      healthy: false,
    });
    expect(stuck.leasePolicies).toBeGreaterThan(0);
    expect(await observedStates(stuck)).toEqual([LEASE_SIGNER_OUT_OF_VERIFICATION, LEASE_SIGNER_UNTRUSTED]);

    sent.splice(0);
    await service.reconcile();

    expect((await loadLeaseCluster(db))?.signingKeyId).toBe(NEXT_KEY_ID);
    expect(await service.retainedSigningKeyIds()).toEqual([NEXT_KEY_ID]);
    const after = await state();
    const previous = decodeLeaseSignedBlock(Buffer.from(before.block, 'base64'));
    const current = decodeLeaseSignedBlock(Buffer.from(after.block, 'base64'));
    expect(after.version).toBe(before.version);
    expect(current.signingKeyId).toBe(NEXT_KEY_ID);
    expect(current.payload.equals(previous.payload)).toBe(true);

    // The daemon that never held the previous key: it is handed the keys in verification only, and the links it
    // can follow from them, and the manifest verifies with what it is handed.
    const sync = sent.find((entry) => entry.nodeId === FRESH)?.command.syncAvailabilityLease;
    expect(sync).toBeDefined();
    expect(sync!.policyKeys.map((key) => key.keyId)).toEqual([NEXT_KEY_ID]);
    const nextLink = (await service.relayPolicyFields()).leaseKeyRotations.find((link) => link.keyId === NEXT_KEY_ID)!;
    expect(sync!.keyRotations).toEqual([encodeLeaseKeyRotation(nextLink)]);
    expect(sync!.manifests.length).toBeGreaterThan(0);
    for (const manifest of sync!.manifests) {
      expect(verifies(Buffer.from(manifest), nextKey.publicKey)).toBe(true);
      expect(verifies(Buffer.from(manifest), policyKey.publicKey)).toBe(false);
    }

    // A member that held the previous key still gets the chain from it.
    const member = sent.find((entry) => entry.nodeId === NODES[1])?.command.syncAvailabilityLease;
    expect(member?.keyRotations.length).toBe(2);

    // The holder has not reported the active key yet; once it does, the read is clean and both alerts resolve.
    const switched = await service.getSigningView();
    expect(switched).toMatchObject({
      signingKeyId: NEXT_KEY_ID,
      signingKeyStatus: 'active',
      signingKeyInVerification: true,
      untrustingMemberIds: [NODES[0]],
      healthy: false,
    });
    expect(await observedStates(switched)).toEqual(['ok', LEASE_SIGNER_UNTRUSTED]);
    await service.ingestDaemonReport(NODES[0], 'docker', {
      ...holding(NODES[0]),
      trustedPolicyKeyIds: [KEY_ID, NEXT_KEY_ID],
    });
    const clean = await service.getSigningView();
    expect(clean).toMatchObject({ untrustingMembers: 0, healthy: true });
    expect(await observedStates(clean)).toEqual(['ok', 'ok']);
  });

  it('signs again a manifest the policies step left with an earlier key', async () => {
    const current = await state();
    const block = decodeLeaseSignedBlock(Buffer.from(current.block, 'base64'));
    const old = Buffer.from(current.block, 'base64');
    // The same payload under the retired key, as a policy the policies step did not publish would keep it.
    const stale = sign(null, leaseBlockMessage(block.kind, block.payload), policyKey.privateKey);
    await q('update docker_availability_lease_state set manifest_block = $2 where policy_id = $1', [
      POLICY,
      encodeLeaseSignedBlock({ ...block, signingKeyId: KEY_ID, signature: stale }).toString('base64'),
    ]);
    const cluster = new AvailabilityLeaseCluster(db, signPayload);
    expect(await cluster.resignManifests((await loadLeaseCluster(db))!)).toBe(true);
    expect((await state()).block).toBe(old.toString('base64'));
    expect(await cluster.resignManifests((await loadLeaseCluster(db))!)).toBe(false);
  });

  it('hands daemons the policy keys in the order they were created, not by key id', async () => {
    advance(1_000);
    // A pending key whose id sorts before the active one.
    const pending = seededEd25519(11);
    await q(
      `insert into relay_policy_signing_keys (key_id, public_key, public_key_fingerprint, status, created_at)
         values ($1, $2, 'sha256:pending', 'pending', $3)`,
      [id(0), pending.publicKey.toString('base64'), new Date(now)]
    );
    sent.splice(0);
    await service.reconcile();
    const sync = sent.find((entry) => entry.nodeId === FRESH)?.command.syncAvailabilityLease;
    expect(sync?.policyKeys.map((key) => key.keyId)).toEqual([NEXT_KEY_ID, id(0)]);
    expect(sync?.keyRotations).toHaveLength(2);
  });
});
