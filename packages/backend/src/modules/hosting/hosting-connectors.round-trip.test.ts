import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { UpdateHostingConnectorSchema } from './hosting.schemas.js';
import { HostingConnectorsService } from './hosting-connectors.service.js';

const ID = '11111111-1111-4111-8111-111111111111';
const PIN = `sha256:${'a'.repeat(64)}`;
const user = { id: 'user-1', scopes: ['integrations:hosting:manage', 'nodes:manage', 'nodes:details'] } as never;

const row = {
  id: ID,
  provider: 'proxmox',
  name: 'Lab',
  baseUrl: 'https://pve.example.test:8006',
  enabled: true,
  tokenLast4: 'cret',
  encryptedToken: JSON.stringify({ sealed: 'token' }),
  capabilities: {},
  syncStatus: 'idle',
  syncLastError: null,
  testedAt: null,
  syncFinishedAt: null,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  settings: {
    kind: 'hosting',
    autoSyncEnabled: true,
    autoSyncIntervalSeconds: 300,
    resourceIds: [],
    adoptionNodeIds: [],
    adoptionEnabled: true,
    tokenId: 'opfield@pve!agent',
    certificateFingerprint: PIN,
    proxmox: {
      nodes: ['pve1'],
      storage: 'local-lvm',
      bridge: 'vmbr0',
      cleanTemplate: false,
      network: 'dhcp',
      maxCpu: 12,
    },
    ownerId: 'owner-1',
    authority: 'proxmox:cluster-1',
  },
};

const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
const { certificateFingerprint: _pin, ...pinless } = row.settings;
const caRow = { ...row, settings: { ...pinless, caCertificate: PEM } };

function service(stored: typeof row | typeof caRow = row) {
  const crypto = { decryptString: vi.fn(() => 'secret') };
  const created = new HostingConnectorsService(
    {} as never,
    crypto as never,
    {} as never,
    {} as never,
    {} as never,
    vi.fn() as never
  );
  vi.spyOn(created, 'get').mockResolvedValue(stored as never);
  const updateLimits = vi.fn(async () => 'limits saved');
  (created as unknown as { updateLimits: typeof updateLimits }).updateLimits = updateLimits;
  return { created, updateLimits };
}

/** The body a client builds from GET /integrations/hosting/{id}: its own fields, settings as read. */
function bodyFromRead(view: ReturnType<HostingConnectorsService['safe']>, settings: Record<string, unknown>) {
  return UpdateHostingConnectorSchema.parse({
    provider: view.provider,
    name: view.name,
    baseUrl: view.baseUrl,
    enabled: view.enabled,
    settings,
  });
}

describe('hosting integration read and written back', () => {
  it('saves the settings read from the integration without a fresh token', async () => {
    const { created, updateLimits } = service();
    const view = created.safe(row as never);
    expect(view.certificateFingerprint).toBe(PIN);

    await expect(created.update(ID, bodyFromRead(view, view.settings), user)).resolves.toBe('limits saved');
    const raised = { ...view.settings, proxmox: { ...view.settings.proxmox!, maxCpu: 16 } };
    await expect(created.update(ID, bodyFromRead(view, raised), user)).resolves.toBe('limits saved');
    expect(updateLimits).toHaveBeenCalledTimes(2);
  });

  it('still asks for a fresh token when the address or the TLS trust changes', async () => {
    const { created, updateLimits } = service();
    const view = created.safe(row as never);
    const otherPin = `sha256:${'b'.repeat(64)}`;

    await expect(
      created.update(ID, bodyFromRead(view, { ...view.settings, certificateFingerprint: otherPin }), user)
    ).rejects.toMatchObject({ code: 'HOSTING_FRESH_TOKEN_REQUIRED' });
    await expect(
      created.update(ID, { ...bodyFromRead(view, view.settings), baseUrl: 'https://pve2.example.test:8006' }, user)
    ).rejects.toMatchObject({ code: 'HOSTING_FRESH_TOKEN_REQUIRED' });
    expect(updateLimits).not.toHaveBeenCalled();
  });

  it('keeps the saved CA when the settings read back carry no PEM, and removes it only when sent empty', async () => {
    const { created, updateLimits } = service(caRow);
    const view = created.safe(caRow as never);
    expect(view.hasCustomCa).toBe(true);
    expect(view.settings).not.toHaveProperty('caCertificate');

    await expect(created.update(ID, bodyFromRead(view, view.settings), user)).resolves.toBe('limits saved');
    expect(updateLimits).toHaveBeenCalledWith(
      caRow,
      expect.anything(),
      expect.objectContaining({ caCertificate: PEM }),
      user
    );
    await expect(
      created.update(ID, bodyFromRead(view, { ...view.settings, caCertificate: '' }), user)
    ).rejects.toMatchObject({ code: 'HOSTING_FRESH_TOKEN_REQUIRED' });
    expect(updateLimits).toHaveBeenCalledTimes(1);
  });
});
