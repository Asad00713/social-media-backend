/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment -- test doubles are loosely typed; jest's asymmetric matchers are typed any */
import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { posts, postHistory, workspace } from '../drizzle/schema';
import { newApprovalRequest } from '../posts/lib/draft-approval';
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
  opts: {
    cleared?: number;
    rowGone?: boolean;
    policy?: string;
    /** The time-zone move refuses (409) before it writes anything. */
    moveRefuses?: boolean;
    /** The live channel throws on emit. */
    emitThrows?: boolean;
  } = {},
) {
  const writes: Write[] = [];
  /** Commits and emits, in the order they happened. */
  const timeline: string[] = [];
  const realtime = {
    emit: jest.fn(() => {
      timeline.push('emit');
      if (opts.emitThrows) throw new Error('socket gone');
    }),
  };
  // Drafts waiting on an approver: what the clear reads (locked) and counts.
  const cleared = Array.from({ length: opts.cleared ?? 0 }, (_, i) => ({
    id: `p-${i}`,
    content: 'caption',
    mediaItems: [],
    platformContent: {},
    targets: [],
    metadata: { approval: newApprovalRequest('author') },
  }));
  // One executor shape for the root db and both transactions, tagged so a
  // test can tell which one ran each write.
  const executor = (on: string) => ({
    // Locked reads: the drafts the clear counts.
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          for: async () => (table === posts ? cleared : []),
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: SQL) => {
          const record = () => writes.push({ on, table, set, where });
          return {
            // The workspace row is written with RETURNING ...
            returning: async () => {
              record();
              return opts.rowGone ? [] : [{ ...EXISTING, ...set }];
            },
            // ... the clear without.
            then: (ok: (v: unknown) => unknown) => {
              record();
              return Promise.resolve(undefined).then(ok);
            },
          };
        },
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
  const transaction = jest.fn(async (fn: (tx: unknown) => unknown) => {
    const result = await fn(executor('tx'));
    timeline.push('commit');
    return result;
  });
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
        if (opts.moveRefuses) {
          throw new ConflictException({ code: 'TIMEZONE_MOVE_IN_PROGRESS' });
        }
        await options?.writeFirst?.(executor('moveTx'));
        timeline.push('commit');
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
    realtime as never,
  );
  return { service, writes, transaction, timezoneMove, realtime, timeline };
}

const postClears = (writes: Write[]) => writes.filter((w) => w.table === posts);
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
        previousStatus: 'draft',
        newStatus: 'draft',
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

describe('WorkspaceService.update tells open tabs the policy changed', () => {
  afterEach(() => jest.restoreAllMocks());

  it('switching to none emits once, after the commit, with how many it cleared', async () => {
    const { service, realtime, timeline } = makeService({ cleared: 3 });

    await service.update('ws-1', { approvalPolicy: 'none' }, 'u-admin');

    expect(realtime.emit).toHaveBeenCalledTimes(1);
    expect(realtime.emit).toHaveBeenCalledWith(
      'ws-1',
      'approval.policy_changed',
      {
        workspaceId: 'ws-1',
        policy: 'none',
        clearedApprovals: 3,
        actorId: 'u-admin',
        at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      },
    );
    // A tab that refetches on the event must read what was committed.
    expect(timeline).toEqual(['commit', 'emit']);
  });

  it.each([
    ['none', 'members'],
    ['none', 'everyone'],
    ['members', 'everyone'],
    ['everyone', 'members'],
  ] as const)('%s to %s emits once, clearing nothing', async (from, to) => {
    const { service, realtime } = makeService({ cleared: 4, policy: from });

    await service.update('ws-1', { approvalPolicy: to }, 'u-admin');

    expect(realtime.emit).toHaveBeenCalledTimes(1);
    expect(realtime.emit).toHaveBeenCalledWith(
      'ws-1',
      'approval.policy_changed',
      expect.objectContaining({ policy: to, clearedApprovals: 0 }),
    );
  });

  it('with a time-zone move too, emits after the move commits', async () => {
    const { service, realtime, timeline } = makeService({ cleared: 2 });

    await service.update(
      'ws-1',
      {
        approvalPolicy: 'none',
        timezone: 'Asia/Karachi',
        applyTimezoneToChannels: true,
      },
      'u-admin',
    );

    expect(realtime.emit).toHaveBeenCalledWith(
      'ws-1',
      'approval.policy_changed',
      expect.objectContaining({ policy: 'none', clearedApprovals: 2 }),
    );
    expect(timeline).toEqual(['commit', 'emit']);
  });

  it.each(['none', 'members', 'everyone'] as const)(
    'a save that keeps %s emits nothing',
    async (policy) => {
      // Under none a save can still clear a request left behind; the policy
      // itself did not move, so no tab needs telling.
      const { service, realtime } = makeService({ cleared: 1, policy });

      await service.update('ws-1', { approvalPolicy: policy }, 'u-admin');

      expect(realtime.emit).not.toHaveBeenCalled();
    },
  );

  it('a save that does not name the policy emits nothing', async () => {
    const { service, realtime } = makeService();

    await service.update('ws-1', { name: 'Renamed' }, 'u-admin');

    expect(realtime.emit).not.toHaveBeenCalled();
  });

  it('emits nothing when the save fails', async () => {
    const gone = makeService({ rowGone: true });
    await expect(
      gone.service.update('ws-1', { approvalPolicy: 'none' }, 'u-admin'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(gone.realtime.emit).not.toHaveBeenCalled();

    const refused = makeService({ moveRefuses: true });
    await expect(
      refused.service.update(
        'ws-1',
        {
          approvalPolicy: 'none',
          timezone: 'Asia/Karachi',
          applyTimezoneToChannels: true,
        },
        'u-admin',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(refused.realtime.emit).not.toHaveBeenCalled();
  });

  it('a live channel that throws never fails the save, and is logged', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { service, writes } = makeService({ cleared: 2, emitThrows: true });

    const res = await service.update(
      'ws-1',
      { approvalPolicy: 'none' },
      'u-admin',
    );

    expect(res.clearedApprovals).toBe(2);
    expect(postClears(writes)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('socket gone'));
  });
});
