/* eslint-disable @typescript-eslint/require-await -- test doubles are loosely typed */
import { NotFoundException } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { posts, postHistory, workspace } from '../drizzle/schema';
import type { CloudflareR2Service } from '../media/cloudflare-r2.service';
import { WorkspaceService } from './workspace.service';
import type { WorkspaceTimezoneMoveService } from './workspace-timezone-move.service';

jest.mock('../insights/reports/lib/reschedule');

/**
 * Switching the approval policy to `none` clears every live post's approval
 * request in the SAME transaction as the policy write, and says how many.
 * Switching between `members` and `everyone` clears nothing.
 */
const EXISTING = {
  id: 'ws-1',
  name: 'Acme',
  slug: 'acme',
  ownerId: 'owner-1',
  timezone: 'UTC',
  approvalPolicy: 'members',
};

interface Write {
  /** Which executor ran it: 'root', 'tx' or 'moveTx'. */
  on: string;
  table: unknown;
  set?: Record<string, unknown>;
  where?: SQL;
  values?: Record<string, unknown>[];
}

function makeService(
  opts: { cleared?: number; rowGone?: boolean; policy?: string } = {},
) {
  const writes: Write[] = [];
  const cleared = Array.from({ length: opts.cleared ?? 0 }, (_, i) => ({
    id: `p-${i}`,
    status: i % 2 ? 'scheduled' : 'draft',
  }));
  // One executor shape for the root db and both transactions, tagged so a
  // test can tell which one ran each write.
  const executor = (on: string) => ({
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: SQL) => ({
          returning: async () => {
            writes.push({ on, table, set, where });
            if (table === workspace) {
              return opts.rowGone ? [] : [{ ...EXISTING, ...set }];
            }
            return table === posts ? cleared : [];
          },
        }),
      }),
    }),
    insert: (table: unknown) => ({
      values: async (values: Record<string, unknown>[]) => {
        writes.push({ on, table, values });
      },
    }),
  });
  const findFirst = jest
    .fn()
    .mockResolvedValueOnce({
      ...EXISTING,
      approvalPolicy: opts.policy ?? EXISTING.approvalPolicy,
    })
    .mockResolvedValue(undefined);
  const transaction = jest.fn(async (fn: (tx: unknown) => unknown) =>
    fn(executor('tx')),
  );
  const db = {
    ...executor('root'),
    query: { workspace: { findFirst } },
    transaction,
  };
  // Like the real move: the row is written inside its own transaction.
  const timezoneMove = {
    moveExisting: jest.fn(
      async (
        _ws: string,
        _from: string,
        _to: string,
        options?: { writeFirst?: (tx: unknown) => Promise<void> },
      ) => {
        await options?.writeFirst?.(executor('moveTx'));
        return {
          movedChannels: 0,
          rescheduledPosts: 0,
          queued: false,
          unmovedPosts: 0,
        };
      },
    ),
  };
  const service = new WorkspaceService(
    db as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { isOwnPublicUrl: () => false } as unknown as CloudflareR2Service,
    timezoneMove as unknown as WorkspaceTimezoneMoveService,
    {} as never,
  );
  return { service, writes, transaction, timezoneMove };
}

const postClears = (writes: Write[]) =>
  writes.filter((w) => w.table === posts);
const historyRows = (writes: Write[]) =>
  writes.filter((w) => w.table === postHistory).flatMap((w) => w.values ?? []);

describe('WorkspaceService.update approval policy', () => {
  it('switching to none clears the requests in the same transaction as the policy, and counts them', async () => {
    const { service, writes, transaction } = makeService({ cleared: 3 });

    const res = await service.update(
      'ws-1',
      { approvalPolicy: 'none' },
      'u-admin',
    );

    expect(res.clearedApprovals).toBe(3);
    expect(transaction).toHaveBeenCalledTimes(1);
    // The policy row, the clear and its history: all on the transaction,
    // none on the root connection.
    expect(writes.map((w) => [w.on, w.table])).toEqual([
      ['tx', workspace],
      ['tx', posts],
      ['tx', postHistory],
    ]);
    expect(writes[0].set).toMatchObject({ approvalPolicy: 'none' });
  });

  it("clears this workspace's posts only", async () => {
    const { service, writes } = makeService({ cleared: 1 });

    await service.update('ws-1', { approvalPolicy: 'none' }, 'u-admin');

    const [clear] = postClears(writes);
    const { sql, params } = new PgDialect().sqlToQuery(clear.where!);
    expect(sql).toMatch(/"posts"\."workspace_id" = \$1/);
    expect(params[0]).toBe('ws-1');
  });

  it('records each cleared post as approval_cleared by the caller', async () => {
    const { service, writes } = makeService({ cleared: 2 });

    await service.update('ws-1', { approvalPolicy: 'none' }, 'u-admin');

    expect(historyRows(writes)).toEqual([
      expect.objectContaining({
        postId: 'p-0',
        action: 'approval_cleared',
        previousStatus: 'draft',
        newStatus: 'draft',
        performedById: 'u-admin',
      }),
      expect.objectContaining({
        postId: 'p-1',
        action: 'approval_cleared',
        previousStatus: 'scheduled',
        newStatus: 'scheduled',
        performedById: 'u-admin',
      }),
    ]);
  });

  it.each(['members', 'everyone'] as const)(
    'switching to %s clears nothing and answers 0',
    async (approvalPolicy) => {
      const { service, writes } = makeService({ cleared: 5 });

      const res = await service.update('ws-1', { approvalPolicy }, 'u-admin');

      expect(res.clearedApprovals).toBe(0);
      expect(postClears(writes)).toEqual([]);
      expect(historyRows(writes)).toEqual([]);
    },
  );

  it('saving none again clears what a save wrote back just as it changed', async () => {
    // Already off, yet one request is left: a composer save that read the
    // row before the switch wrote it back after. Saving again clears it.
    const { service, writes } = makeService({ cleared: 1, policy: 'none' });

    const res = await service.update(
      'ws-1',
      { approvalPolicy: 'none' },
      'u-admin',
    );

    expect(res.clearedApprovals).toBe(1);
    expect(postClears(writes)).toHaveLength(1);
  });

  it('a save that does not name the policy clears nothing and answers 0', async () => {
    const { service, writes } = makeService({ cleared: 5 });

    const res = await service.update('ws-1', { name: 'Renamed' }, 'u-admin');

    expect(res.clearedApprovals).toBe(0);
    expect(postClears(writes)).toEqual([]);
  });

  it('with a time-zone move too, clears inside the move transaction', async () => {
    const { service, writes, transaction } = makeService({ cleared: 2 });

    const res = await service.update(
      'ws-1',
      {
        approvalPolicy: 'none',
        timezone: 'Asia/Karachi',
        applyTimezoneToChannels: true,
      },
      'u-admin',
    );

    expect(res.clearedApprovals).toBe(2);
    // One transaction, the move's: a 409 there saves neither.
    expect(transaction).not.toHaveBeenCalled();
    expect(writes.map((w) => [w.on, w.table])).toEqual([
      ['moveTx', workspace],
      ['moveTx', posts],
      ['moveTx', postHistory],
    ]);
  });

  it('clears nothing when the workspace was deleted between the read and the write', async () => {
    const { service, writes } = makeService({ cleared: 2, rowGone: true });

    await expect(
      service.update('ws-1', { approvalPolicy: 'none' }, 'u-admin'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(postClears(writes)).toEqual([]);
  });
});
