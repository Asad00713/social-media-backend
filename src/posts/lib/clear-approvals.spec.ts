/* eslint-disable @typescript-eslint/require-await -- test doubles are loosely typed */
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { posts, postHistory } from '../../drizzle/schema/posts.schema';
import { clearWorkspaceApprovals } from './clear-approvals';

/**
 * Switching the workspace approval policy to `none` removes every live
 * post's `metadata.approval`, drafts and scheduled alike, and records it.
 *
 * The UPDATE is asserted as rendered SQL with its parameters: asserting only
 * on what the fake returned would pass on a clear that hit every workspace.
 */
const dialect = new PgDialect();
const render = (q: SQL) => dialect.sqlToQuery(q);

interface Update {
  table: unknown;
  set: Record<string, unknown>;
  where: SQL;
}

function fakeDb(cleared: Array<{ id: string; status: string }>) {
  const updates: Update[] = [];
  const inserts: Array<{ table: unknown; values: Record<string, unknown>[] }> =
    [];
  const db = {
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: SQL) => ({
          returning: async () => {
            updates.push({ table, set, where });
            return cleared;
          },
        }),
      }),
    }),
    insert: (table: unknown) => ({
      values: async (values: Record<string, unknown>[]) => {
        inserts.push({ table, values });
      },
    }),
  };
  return { db, updates, inserts };
}

describe('clearWorkspaceApprovals', () => {
  it('removes only the approval key, and only that: no edit stamp', async () => {
    const { db, updates } = fakeDb([{ id: 'p1', status: 'draft' }]);
    await clearWorkspaceApprovals(db as never, 'ws-1', 'u-admin');

    expect(updates).toHaveLength(1);
    expect(updates[0].table).toBe(posts);
    // Clearing a request is not an edit: updated_at is what approve() uses
    // to spot one, so it is left alone.
    expect(Object.keys(updates[0].set)).toEqual(['metadata']);
    expect(render(updates[0].set.metadata as SQL).sql).toBe(
      `"posts"."metadata" - 'approval'`,
    );
  });

  it("touches this workspace's live posts that carry a request, whatever their status", async () => {
    const { db, updates } = fakeDb([]);
    await clearWorkspaceApprovals(db as never, 'ws-1', 'u-admin');

    const { sql, params } = render(updates[0].where);
    expect(sql).toMatch(/"posts"\."workspace_id" = \$1/);
    expect(params[0]).toBe('ws-1');
    expect(sql).toContain('"posts"."deleted_at" is null');
    expect(sql).toContain(`"posts"."metadata" ? 'approval'`);
    // Drafts AND scheduled (and a published series source, whose next
    // occurrence would otherwise be held for approval): no status filter.
    expect(sql).not.toContain('"posts"."status"');
  });

  it('writes one approval_cleared history row per post, by the caller', async () => {
    const { db, inserts } = fakeDb([
      { id: 'p-draft', status: 'draft' },
      { id: 'p-scheduled', status: 'scheduled' },
    ]);
    await expect(
      clearWorkspaceApprovals(db as never, 'ws-1', 'u-admin'),
    ).resolves.toBe(2);

    expect(inserts).toHaveLength(1);
    expect(inserts[0].table).toBe(postHistory);
    expect(inserts[0].values).toEqual([
      {
        postId: 'p-draft',
        action: 'approval_cleared',
        previousStatus: 'draft',
        newStatus: 'draft',
        performedById: 'u-admin',
        details: { reason: 'approvals_turned_off' },
      },
      {
        postId: 'p-scheduled',
        action: 'approval_cleared',
        previousStatus: 'scheduled',
        newStatus: 'scheduled',
        performedById: 'u-admin',
        details: { reason: 'approvals_turned_off' },
      },
    ]);
  });

  it('writes no history and answers 0 when nothing carried a request', async () => {
    const { db, inserts } = fakeDb([]);
    await expect(
      clearWorkspaceApprovals(db as never, 'ws-1', 'u-admin'),
    ).resolves.toBe(0);
    expect(inserts).toEqual([]);
  });

  it('writes a large workspace history in batches, one row per post', async () => {
    // Enough rows that one INSERT of them all would pass the ceiling.
    const many = Array.from({ length: 12_000 }, (_, i) => ({
      id: `p-${i}`,
      status: 'draft',
    }));
    const { db, inserts } = fakeDb(many);
    await expect(
      clearWorkspaceApprovals(db as never, 'ws-1', 'u-admin'),
    ).resolves.toBe(12_000);
    // Under Postgres' 65,535-parameter ceiling per statement.
    for (const batch of inserts) {
      expect(batch.values.length * 6).toBeLessThan(65_535);
    }
    expect(inserts.flatMap((b) => b.values.map((v) => v.postId))).toEqual(
      many.map((m) => m.id),
    );
  });
});
