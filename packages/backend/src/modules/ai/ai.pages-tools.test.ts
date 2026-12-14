import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { container } from '@/container.js';
import { LicensePolicyService } from '@/modules/license/license-policy.service.js';
import { PageDeploymentService } from '@/modules/pages/deployments/page-deployment.service.js';
import { managePages } from './ai.pages-tools.js';
import { RESOURCE_SETUP_AI_TOOLS } from './ai.tools.resource-setup.js';
import { createAIToolArgumentValidator } from './ai-tool-contract.js';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const USER = { id: 'user-1', scopes: [`pages:view:${PROJECT_ID}`] } as never;
const LIVE = { id: 'deployment-live', status: 'ready' };
const REMOVED = { id: 'deployment-removed', status: 'deleted' };

async function listedIds(extra: Record<string, unknown>) {
  const result = (await managePages(USER, { operation: 'deployment_list', projectId: PROJECT_ID, ...extra })) as {
    data: Array<{ id: string }>;
  };
  return result.data.map((deployment) => deployment.id);
}

describe('manage_pages deployment_list', () => {
  const list = vi.fn();
  const policy = {
    requireFeature: vi.fn(async () => undefined),
    requireFeatureForExistingRuntime: vi.fn(async () => undefined),
  };

  beforeEach(() => {
    vi.spyOn(container, 'resolve').mockImplementation(((token: unknown) => {
      if (token === PageDeploymentService) return { list };
      if (token === LicensePolicyService) return policy;
      // Services deployment_list does not reach (it resolves the Pages profile up front).
      return {};
    }) as never);
    list.mockReset();
    list.mockImplementation(async (_projectId: string, query: { includeDeleted: boolean }) => ({
      data: query.includeDeleted ? [LIVE, REMOVED] : [LIVE],
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('takes includeDeleted as a declared argument', () => {
    const validator = createAIToolArgumentValidator(RESOURCE_SETUP_AI_TOOLS);
    expect(
      validator.validate('manage_pages', { operation: 'deployment_list', projectId: PROJECT_ID, includeDeleted: true })
        .ok
    ).toBe(true);
  });

  it('lists deleted deployments when they are asked for, like the REST list', async () => {
    expect(await listedIds({ includeDeleted: true })).toEqual([LIVE.id, REMOVED.id]);
    expect(list).toHaveBeenCalledWith(PROJECT_ID, expect.objectContaining({ includeDeleted: true }));
  });

  it('leaves deleted deployments out otherwise', async () => {
    expect(await listedIds({ includeDeleted: false })).toEqual([LIVE.id]);
    expect(await listedIds({})).toEqual([LIVE.id]);
    expect(list).toHaveBeenNthCalledWith(1, PROJECT_ID, { page: 1, limit: 20, includeDeleted: false });
    expect(list).toHaveBeenNthCalledWith(2, PROJECT_ID, { page: 1, limit: 20, includeDeleted: false });
  });
});
