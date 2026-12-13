import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { container } from '@/container.js';
import { executeNodeTool } from '@/modules/ai/ai.node-tools.js';
import { SystemCAService } from '@/services/system-ca.service.js';
import type { User } from '@/types.js';
import { createNodeForActor, regenerateNodeEnrollmentTokenForActor } from './node-actions.js';
import { CreateNodeSchema } from './nodes.schemas.js';

const FOLDER = '22222222-2222-4222-8222-222222222222';
const NODE = '11111111-1111-4111-8111-111111111111';
const FOLDER_CREATOR = [`nodes:create:folder/${FOLDER}`];
const ADMIN = ['admin:system', 'nodes:create'];

function nodesService(type = 'relay') {
  return {
    create: vi.fn().mockResolvedValue({ node: { id: NODE, type }, enrollmentToken: 'gw_node_v2_token' }),
    get: vi.fn().mockResolvedValue({ id: NODE, type, folderId: FOLDER, metadata: { createdById: 'member' } }),
    regenerateEnrollmentToken: vi.fn().mockResolvedValue({ enrollmentToken: 'gw_node_v2_new' }),
  };
}

function relayInput(serviceAddresses = ['203.0.113.10'], folderId: string | null = null) {
  return CreateNodeSchema.parse({ type: 'relay', hostname: 'relay-1', folderId, serviceAddresses });
}

function useControlPlaneNames(names: string[]) {
  container.registerInstance(SystemCAService, {
    controlPlaneServerNames: vi.fn().mockResolvedValue(names),
  } as unknown as SystemCAService);
}

afterEach(() => {
  container.clearInstances();
});

describe('relay node creation', () => {
  it('refuses a relay from a folder-scoped nodes:create holder without admin:system', async () => {
    useControlPlaneNames([]);
    const service = nodesService();
    await expect(
      createNodeForActor({ id: 'member', scopes: FOLDER_CREATOR }, relayInput(undefined, FOLDER), service as never)
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      createNodeForActor({ id: 'member', scopes: ['nodes:create'] }, relayInput(), service as never)
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(service.create).not.toHaveBeenCalled();
  });

  it('lets an administrator create a relay', async () => {
    useControlPlaneNames(['opfield.example.test', '198.51.100.7']);
    const service = nodesService();
    await createNodeForActor({ id: 'admin', scopes: ADMIN }, relayInput(), service as never);
    expect(service.create).toHaveBeenCalledTimes(1);
  });

  it("refuses a relay named after Opfield's gRPC host, its public address or app", async () => {
    useControlPlaneNames(['opfield.example.test', '198.51.100.7']);
    const service = nodesService();
    for (const address of ['opfield.example.test', 'OPFIELD.example.test.', '198.51.100.7']) {
      await expect(
        createNodeForActor({ id: 'admin', scopes: ADMIN }, relayInput([address]), service as never)
      ).rejects.toMatchObject({ statusCode: 400, code: 'RESERVED_SERVICE_ADDRESS' });
    }
    for (const address of ['app', 'relay', 'localhost', '127.0.0.1', '::1']) {
      expect(() => relayInput([address])).toThrow(/reserved for Opfield/);
    }
    expect(service.create).not.toHaveBeenCalled();
  });

  it('refuses a new enrollment token for a relay without admin:system', async () => {
    const service = nodesService();
    await expect(
      regenerateNodeEnrollmentTokenForActor({ id: 'member', scopes: FOLDER_CREATOR }, NODE, service as never)
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      regenerateNodeEnrollmentTokenForActor({ id: 'member', scopes: [`nodes:manage:${NODE}`] }, NODE, service as never)
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(service.regenerateEnrollmentToken).not.toHaveBeenCalled();

    await regenerateNodeEnrollmentTokenForActor(
      { id: 'admin', scopes: ['admin:system', `nodes:manage:${NODE}`] },
      NODE,
      service as never
    );
    expect(service.regenerateEnrollmentToken).toHaveBeenCalledTimes(1);
  });

  it('refuses the same relay through the MCP and assistant create_node tool', async () => {
    useControlPlaneNames([]);
    const user = { id: 'member', scopes: FOLDER_CREATOR } as unknown as User;
    for (const source of ['mcp', 'ai'] as const) {
      const service = nodesService();
      await expect(
        executeNodeTool({ nodesService: service as never, source }, user, 'create_node', {
          type: 'relay',
          hostname: 'relay-1',
          folderId: FOLDER,
          serviceAddresses: ['203.0.113.10'],
        })
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(service.create).not.toHaveBeenCalled();
    }
  });
});
