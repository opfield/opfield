import { afterEach, describe, expect, it, vi } from 'vitest';
import { container } from '@/container.js';
import { AppError } from '@/middleware/error-handler.js';
import { LoggingFeatureService } from '@/modules/logging/logging-feature.service.js';
import type { User } from '@/types.js';
import { findResource } from './ai.resource-search.js';

const USER = { id: 'user-1', scopes: ['logs:environments:view', 'logs:schemas:view'] } as unknown as User;

function search(loggingEnabled: boolean) {
  container.registerInstance(LoggingFeatureService, {
    isEnabled: () => loggingEnabled,
  } as unknown as LoggingFeatureService);
  const executeToolInternal = vi.fn(async (_user: User, _tool: string, args: Record<string, unknown>) => {
    if (!loggingEnabled) throw new AppError(503, 'LOGGING_DISABLED', 'External logging is disabled');
    return { data: [{ id: `${args.resource}-1`, name: 'audit trail' }] };
  });
  const result = findResource({ executeToolInternal } as never, USER, {
    query: 'audit',
    types: ['logging_environment', 'logging_schema'],
  });
  return { result, executeToolInternal };
}

describe('resource search with external logging', () => {
  afterEach(() => {
    container.clearInstances();
  });

  it('skips logging environments and schemas while external logging is off', async () => {
    const { result, executeToolInternal } = search(false);

    await expect(result).resolves.toMatchObject({ results: [], total: 0, errors: undefined });
    expect(executeToolInternal).not.toHaveBeenCalled();
  });

  it('finds them while it is on', async () => {
    const { result } = search(true);

    const found = await result;
    expect(found.errors).toBeUndefined();
    expect(found.results.map((item) => item.type)).toEqual(['logging_environment', 'logging_schema']);
  });
});
