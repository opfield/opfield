// The schema barrel first, in its production order: the per-table modules import each other circularly.
import '@/db/schema/index.js';
import { describe, expect, it, vi } from 'vitest';
import { CAService } from './ca.service.js';

const PARENT = 'aaaaaaaa-0000-4000-8000-000000000001';
const VISIBLE_CHILD = 'aaaaaaaa-0000-4000-8000-000000000002';
const HIDDEN_CHILD = 'aaaaaaaa-0000-4000-8000-000000000003';

function service() {
  const db = {
    query: {
      certificateAuthorities: {
        findFirst: vi.fn(async () => ({ id: PARENT, isSystem: false, type: 'root' })),
        findMany: vi.fn(async () => [
          { id: VISIBLE_CHILD, commonName: 'Issuing CA', type: 'intermediate' },
          { id: HIDDEN_CHILD, commonName: 'Team CA', type: 'intermediate' },
        ]),
      },
    },
    select: () => ({ from: () => ({ where: async () => [{ count: 0 }] }) }),
    delete: vi.fn(),
  };
  return { ca: new CAService(db as never, {} as never, { log: vi.fn() } as never), db };
}

describe('deleting a CA that still has child CAs', () => {
  it('names the child CAs the caller may view and counts the others, with the same refusal', async () => {
    const { ca, db } = service();

    const refusal = ca.deleteCA(PARENT, 'user-1', { canView: (id) => id === VISIBLE_CHILD });

    await expect(refusal).rejects.toMatchObject({
      statusCode: 400,
      code: 'CA_HAS_CHILDREN',
      message: 'Cannot delete CA that has child CAs',
      details: {
        childCount: 2,
        children: [{ id: VISIBLE_CHILD, commonName: 'Issuing CA', type: 'intermediate' }],
        otherChildCount: 1,
      },
    });
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('only counts the child CAs when nothing says which the caller may view', async () => {
    const { ca } = service();

    await expect(ca.deleteCA(PARENT, 'user-1')).rejects.toMatchObject({
      code: 'CA_HAS_CHILDREN',
      details: { childCount: 2, children: [], otherChildCount: 2 },
    });
  });
});
