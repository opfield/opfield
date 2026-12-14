// The schema barrel first, in its production order: the per-table modules import each other circularly.
import '@/db/schema/index.js';
import { describe, expect, it } from 'vitest';
import { nodeManagedDatabasesRefusal } from './node-removal-references.js';

const NODE = 'bbbbbbbb-0000-4000-8000-000000000001';

function executor(rows: Array<{ id: string; databaseId: string | null; name: string; type: string }>) {
  return {
    select: () => ({ from: () => ({ where: () => ({ orderBy: async () => rows }) }) }),
  } as never;
}

describe('refusing to remove a node that holds managed databases', () => {
  const rows = [
    { id: 'instance-1', databaseId: 'database-1', name: 'billing', type: 'postgres' },
    { id: 'instance-2', databaseId: 'database-2', name: 'sessions', type: 'redis' },
    { id: 'instance-3', databaseId: null, name: 'creating', type: 'postgres' },
  ];

  it('names the databases the caller may view and counts the others, with the same code and message', async () => {
    const refusal = await nodeManagedDatabasesRefusal(executor(rows), NODE, (id) => id === 'database-1');

    expect(refusal).toMatchObject({
      statusCode: 409,
      code: 'NODE_HAS_MANAGED_DATABASES',
      message: 'Cannot delete node with 3 managed database(s). Reassign or delete them first.',
      details: {
        managedDatabaseCount: 3,
        managedDatabases: [{ id: 'database-1', name: 'billing', type: 'postgres' }],
        otherManagedDatabaseCount: 2,
      },
    });
  });

  it('only counts them when nothing says which the caller may view', async () => {
    const refusal = await nodeManagedDatabasesRefusal(executor(rows), NODE);

    expect(refusal?.details).toEqual({ managedDatabaseCount: 3, managedDatabases: [], otherManagedDatabaseCount: 3 });
  });

  it('does not refuse a node without managed databases', async () => {
    expect(await nodeManagedDatabasesRefusal(executor([]), NODE)).toBeNull();
  });
});
