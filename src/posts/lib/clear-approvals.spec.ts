/* eslint-disable @typescript-eslint/require-await -- test doubles are loosely typed */
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { posts, postHistory } from '../../drizzle/schema/posts.schema';
import { clearWorkspaceApprovals } from './clear-approvals';
import { contentFingerprint, newApprovalRequest } from './draft-approval';

/**
 * Switching the workspace approval policy to `none`:
 * - removes `metadata.approval` from every live post of the workspace,
 *   whatever its status (a published repeating post's request would hold its
 *   series' next post);
 * - counts, and records in history, only the drafts the confirm dialog
 *   counted: awaiting approval (stale grants included) or sent back - the
 *   same `placeApproval` buckets as GET .../approvals/pending-count.
 *
 * The SQL is asserted rendered, with its parameters: asserting on what the
 * fake returned would pass on a clear that hit every workspace.
 */
const dialect = new PgDialect();
const render = (q: SQL) => dialect.sqlToQuery(q);

const CONTENT = {
  content: 'Launch day',
  mediaItems: [],
  platformContent: {},
  targets: [{ channelId: 'c1' }],
};

const draftRow = (id: string, approval: Record<string, unknown>) => ({
  id,
  ...CONTENT,
  metadata: { approval },
});
const awaiting = (id: string) => draftRow(id, newApprovalRequest('author'));
const sentBack = (id: string) =>
  draftRow(id, {
    ...newApprovalRequest('author'),
    rejectedById: 'admin',
    rejectedAt: '2026-12-01T10:00:00.000Z',
    rejectionReason: 'Fix it',
  });
const approved = (id: string) => {
  const approval: Record<string, unknown> = {
    ...newApprovalRequest('author'),
    approvedById: 'admin',
    approvedAt: '2026-12-01T10:00:00.000Z',
  };
  const row = draftRow(id, approval);
  approval.approvedFingerprint = contentFingerprint(row);
  return row;
};
const stale = (id: string) => ({ ...approved(id), content: 'Edited later' });

interface Call {
  op: 'select' | 'update' | 'insert';
  table?: unknown;
  set?: Record<string, unknown>;
  where?: SQL;
  lock?: string;
  values?: Record<string, unknown>[];
}

function fakeDb(drafts: Array<Record<string, unknown>>) {
  const calls: Call[] = [];
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: (where: SQL) => ({
          for: async (lock: string) => {
            calls.push({ op: 'select', table, where, lock });
            return drafts;
          },
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: async (where: SQL) => {
          calls.push({ op: 'update', table, set, where });
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: async (values: Record<string, unknown>[]) => {
        calls.push({ op: 'insert', table, values });
      },
    }),
  };
  return { db, calls };
}

const clear = (drafts: Array<Record<string, unknown>>) => {
  const { db, calls } = fakeDb(drafts);
  return {
    calls,
    run: () => clearWorkspaceApprovals(db as never, 'ws-1', 'u-admin'),
  };
};

describe('clearWorkspaceApprovals', () => {
  it('counts only drafts awaiting approval or sent back, never approved ones', async () => {
    const h = clear([
      awaiting('p-awaiting'),
      stale('p-stale'),
      sentBack('p-sent-back'),
      approved('p-approved'),
    ]);
    await expect(h.run()).resolves.toBe(3);
  });

  it('records history for those drafts only, by the caller', async () => {
    const h = clear([awaiting('p-awaiting'), approved('p-approved')]);
    await h.run();
    const history = h.calls.filter((c) => c.op === 'insert');
    expect(history).toHaveLength(1);
    expect(history[0].table).toBe(postHistory);
    expect(history[0].values).toEqual([
      {
        postId: 'p-awaiting',
        action: 'approval_cleared',
        previousStatus: 'draft',
        newStatus: 'draft',
        performedById: 'u-admin',
        details: { reason: 'approvals_turned_off' },
      },
    ]);
  });

  it("reads this workspace's live drafts with a request, locked, before clearing", async () => {
    const h = clear([awaiting('p1')]);
    await h.run();
    expect(h.calls.map((c) => c.op)).toEqual(['select', 'update', 'insert']);
    const [read] = h.calls;
    expect(read.table).toBe(posts);
    // Locked so an answer cannot land between the count and the clear.
    expect(read.lock).toBe('update');
    const { sql, params } = render(read.where!);
    expect(sql).toMatch(/"posts"\."workspace_id" = \$1/);
    expect(params[0]).toBe('ws-1');
    expect(sql).toContain('"posts"."status" = ');
    expect(params).toContain('draft');
    expect(sql).toContain('"posts"."deleted_at" is null');
    expect(sql).toContain(`"posts"."metadata" ? 'approval'`);
  });

  it("clears every live post's key in this workspace whatever its status, and only the key", async () => {
    const h = clear([]);
    await h.run();
    const update = h.calls.find((c) => c.op === 'update')!;
    expect(update.table).toBe(posts);
    // Clearing is not an edit: updated_at is what approve() reads.
    expect(Object.keys(update.set!)).toEqual(['metadata']);
    expect(render(update.set!.metadata as SQL).sql).toBe(
      `"posts"."metadata" - 'approval'`,
    );
    const { sql, params } = render(update.where!);
    expect(sql).toMatch(/"posts"\."workspace_id" = \$1/);
    expect(params[0]).toBe('ws-1');
    expect(sql).toContain('"posts"."deleted_at" is null');
    expect(sql).toContain(`"posts"."metadata" ? 'approval'`);
    // Scheduled and published posts too.
    expect(sql).not.toContain('"posts"."status"');
  });

  it('with nothing pending, still clears but writes no history and answers 0', async () => {
    const h = clear([approved('p-approved')]);
    await expect(h.run()).resolves.toBe(0);
    expect(h.calls.map((c) => c.op)).toEqual(['select', 'update']);
  });

  it('writes a large history in batches, one row per counted draft', async () => {
    // Enough rows that one INSERT of them all would pass the ceiling.
    const many = Array.from({ length: 12_000 }, (_, i) => awaiting(`p-${i}`));
    const h = clear(many);
    await expect(h.run()).resolves.toBe(12_000);
    const batches = h.calls.filter((c) => c.op === 'insert');
    // Under Postgres' 65,535-parameter ceiling per statement.
    for (const batch of batches) {
      expect(batch.values!.length * 6).toBeLessThan(65_535);
    }
    expect(batches.flatMap((b) => b.values!.map((v) => v.postId))).toEqual(
      many.map((m) => m.id),
    );
  });
});
