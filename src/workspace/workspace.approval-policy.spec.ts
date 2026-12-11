/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment -- test doubles are loosely typed; jest's asymmetric matchers are typed any */
import {
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { posts, postHistory, workspace } from '../drizzle/schema';
import { newApprovalRequest } from '../posts/lib/draft-approval';
import type { CloudflareR2Service } from '../media/cloudflare-r2.service';
import { rescheduleWorkspaceReports } from '../insights/reports/lib/reschedule';
import { WorkspaceService } from './workspace.service';
import type { WorkspaceTimezoneMoveService } from './workspace-timezone-move.service';

jest.mock('../insights/reports/lib/reschedule');

/**
 * Switching the approval policy to `none` clears every live post's approval
 * request in the SAME transaction as the policy write, and says how many.
 * Switching between `members` and `everyone` clears nothing. Turning
 * approvals on from `none` clears leftovers too, so approvals start clean.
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
    /** The policy the read before the transaction sees. */
    policy?: string;
    /** The policy the locked read inside the transaction sees (defaults to policy). */
    lockedPolicy?: string;
    /** The time-zone move refuses (409) before it writes anything. */
    moveRefuses?: boolean;
    /** The live channel throws on emit. */
    emitThrows?: boolean;
  } = {},
) {
  const writes: Write[] = [];
  /** Commits and emits, in the order they happened. */
  const timeline: string[] = [];
  /** Every locked read: which executor, which table, which lock. */
  const locks: Array<{ on: string; table: unknown; lock: string }> = [];
  jest.mocked(rescheduleWorkspaceReports).mockImplementation(async () => {
    timeline.push('reports');
    return 0;
  });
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
          for: async (lock: string) => {
            locks.push({ on, table, lock });
            if (table === posts) return cleared;
            return [
              {
                approvalPolicy:
                  opts.lockedPolicy ?? opts.policy ?? EXISTING.approvalPolicy,
              },
            ];
          },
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
  return {
    service,
    writes,
    transaction,
    timezoneMove,
    realtime,
    timeline,
    locks,
  };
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
      'u-owner',
      'OWNER',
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

    await service.update(
      'ws-1',
      { approvalPolicy: 'none' },
      'u-owner',
      'OWNER',
    );

    const [clear] = postClears(writes);
    const { sql, params } = new PgDialect().sqlToQuery(clear.where!);
    expect(sql).toMatch(/"posts"\."workspace_id" = \$1/);
    expect(params[0]).toBe('ws-1');
  });

  it('records each cleared post as approval_cleared by the caller', async () => {
    const { service, writes } = makeService({ cleared: 2 });

    await service.update(
      'ws-1',
      { approvalPolicy: 'none' },
      'u-owner',
      'OWNER',
    );

    expect(historyRows(writes)).toEqual([
      expect.objectContaining({
        postId: 'p-0',
        action: 'approval_cleared',
        previousStatus: 'draft',
        newStatus: 'draft',
        performedById: 'u-owner',
      }),
      expect.objectContaining({
        postId: 'p-1',
        action: 'approval_cleared',
        previousStatus: 'draft',
        newStatus: 'draft',
        performedById: 'u-owner',
        details: { reason: 'approvals_turned_off' },
      }),
    ]);
  });

  it.each(['members', 'everyone'] as const)(
    'switching to %s clears nothing and answers 0',
    async (approvalPolicy) => {
      const { service, writes } = makeService({ cleared: 5 });

      const res = await service.update(
        'ws-1',
        { approvalPolicy },
        'u-owner',
        'OWNER',
      );

      expect(res.clearedApprovals).toBe(0);
      expect(postClears(writes)).toEqual([]);
      expect(historyRows(writes)).toEqual([]);
    },
  );

  it.each(['members', 'everyone'] as const)(
    'turning approvals on (none -> %s) starts clean: leftover requests go, recorded as approvals_turned_on',
    async (approvalPolicy) => {
      // Requests left from before (old code let anyone ask under none, and a
      // save can race the switch off). Under none they were inert; turning
      // approvals on must not bring them back to life.
      const { service, writes } = makeService({ cleared: 2, policy: 'none' });

      const res = await service.update(
        'ws-1',
        { approvalPolicy },
        'u-owner',
        'OWNER',
      );

      expect(res.clearedApprovals).toBe(2);
      expect(writes.map((w) => [w.on, w.table])).toEqual([
        ['tx', workspace],
        ['tx', posts],
        ['tx', postHistory],
      ]);
      expect(historyRows(writes)).toEqual([
        expect.objectContaining({
          postId: 'p-0',
          details: { reason: 'approvals_turned_on' },
        }),
        expect.objectContaining({
          postId: 'p-1',
          details: { reason: 'approvals_turned_on' },
        }),
      ]);
    },
  );

  it('turning on is judged by the locked read: stored none (read before said members) still starts clean', async () => {
    const { service, writes } = makeService({
      cleared: 1,
      policy: 'members',
      lockedPolicy: 'none',
    });

    const res = await service.update(
      'ws-1',
      { approvalPolicy: 'everyone' },
      'u-owner',
      'OWNER',
    );

    expect(res.clearedApprovals).toBe(1);
    expect(postClears(writes)).toHaveLength(1);
  });

  it('saving none again clears what a save wrote back just as it changed', async () => {
    // Already off, yet one request is left: a composer save that read the
    // row before the switch wrote it back after. Saving again clears it.
    const { service, writes } = makeService({ cleared: 1, policy: 'none' });

    const res = await service.update(
      'ws-1',
      { approvalPolicy: 'none' },
      'u-owner',
      'OWNER',
    );

    expect(res.clearedApprovals).toBe(1);
    expect(postClears(writes)).toHaveLength(1);
  });

  it('a save that does not name the policy clears nothing and answers 0', async () => {
    const { service, writes } = makeService({ cleared: 5 });

    const res = await service.update(
      'ws-1',
      { name: 'Renamed' },
      'u-owner',
      'OWNER',
    );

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
      'u-owner',
      'OWNER',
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
      service.update('ws-1', { approvalPolicy: 'none' }, 'u-owner', 'OWNER'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(postClears(writes)).toEqual([]);
  });
});

describe('WorkspaceService.update tells open tabs the policy changed', () => {
  afterEach(() => jest.restoreAllMocks());

  it('switching to none emits once, after the commit, with how many it cleared', async () => {
    const { service, realtime, timeline } = makeService({ cleared: 3 });

    await service.update(
      'ws-1',
      { approvalPolicy: 'none' },
      'u-owner',
      'OWNER',
    );

    expect(realtime.emit).toHaveBeenCalledTimes(1);
    expect(realtime.emit).toHaveBeenCalledWith(
      'ws-1',
      'approval.policy_changed',
      {
        workspaceId: 'ws-1',
        policy: 'none',
        clearedApprovals: 3,
        actorId: 'u-owner',
        at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      },
    );
    // A tab that refetches on the event must read what was committed.
    expect(timeline).toEqual(['commit', 'emit']);
  });

  it.each([
    ['members', 'everyone'],
    ['everyone', 'members'],
  ] as const)('%s to %s emits once, clearing nothing', async (from, to) => {
    const { service, realtime } = makeService({ cleared: 4, policy: from });

    await service.update('ws-1', { approvalPolicy: to }, 'u-owner', 'OWNER');

    expect(realtime.emit).toHaveBeenCalledTimes(1);
    expect(realtime.emit).toHaveBeenCalledWith(
      'ws-1',
      'approval.policy_changed',
      expect.objectContaining({ policy: to, clearedApprovals: 0 }),
    );
  });

  it.each([
    ['none', 'members'],
    ['none', 'everyone'],
  ] as const)(
    '%s to %s emits once, with the leftovers it cleared',
    async (from, to) => {
      const { service, realtime } = makeService({ cleared: 4, policy: from });

      await service.update('ws-1', { approvalPolicy: to }, 'u-owner', 'OWNER');

      expect(realtime.emit).toHaveBeenCalledTimes(1);
      expect(realtime.emit).toHaveBeenCalledWith(
        'ws-1',
        'approval.policy_changed',
        expect.objectContaining({ policy: to, clearedApprovals: 4 }),
      );
    },
  );

  it('with a time-zone move too, emits after the move commits', async () => {
    const { service, realtime, timeline } = makeService({ cleared: 2 });

    await service.update(
      'ws-1',
      {
        approvalPolicy: 'none',
        timezone: 'Asia/Karachi',
        applyTimezoneToChannels: true,
      },
      'u-owner',
      'OWNER',
    );

    expect(realtime.emit).toHaveBeenCalledWith(
      'ws-1',
      'approval.policy_changed',
      expect.objectContaining({ policy: 'none', clearedApprovals: 2 }),
    );
    // The zone changed too, so the reports follow - after the event.
    expect(timeline).toEqual(['commit', 'emit', 'reports']);
  });

  it.each(['none', 'members', 'everyone'] as const)(
    'a save that keeps %s emits nothing',
    async (policy) => {
      // Under none a save can still clear a request left behind; the policy
      // itself did not move, so no tab needs telling.
      const { service, realtime } = makeService({ cleared: 1, policy });

      await service.update(
        'ws-1',
        { approvalPolicy: policy },
        'u-owner',
        'OWNER',
      );

      expect(realtime.emit).not.toHaveBeenCalled();
    },
  );

  it('a save that does not name the policy emits nothing', async () => {
    const { service, realtime } = makeService();

    await service.update('ws-1', { name: 'Renamed' }, 'u-owner', 'OWNER');

    expect(realtime.emit).not.toHaveBeenCalled();
  });

  it('emits nothing when the save fails', async () => {
    const gone = makeService({ rowGone: true });
    await expect(
      gone.service.update(
        'ws-1',
        { approvalPolicy: 'none' },
        'u-owner',
        'OWNER',
      ),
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
        'u-owner',
        'OWNER',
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
      'u-owner',
      'OWNER',
    );

    expect(res.clearedApprovals).toBe(2);
    expect(postClears(writes)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('socket gone'));
  });
});

describe('WorkspaceService.update reads the policy it changes under a lock', () => {
  it('locks the workspace row in the same transaction as the write, before it', async () => {
    const { service, locks, writes, transaction } = makeService();

    await service.update(
      'ws-1',
      { approvalPolicy: 'everyone' },
      'u-owner',
      'OWNER',
    );

    expect(transaction).toHaveBeenCalledTimes(1);
    // NO KEY UPDATE: it still serialises policy saves, but does not
    // conflict with the KEY SHARE lock every foreign-key insert takes, so
    // new posts, notifications and inbox rows keep flowing meanwhile.
    expect(locks[0]).toEqual({
      on: 'tx',
      table: workspace,
      lock: 'no key update',
    });
    expect(writes.map((w) => [w.on, w.table])).toEqual([['tx', workspace]]);
  });

  it('decides "changed" from the locked read, not the read before it', async () => {
    // Someone switched it to none between the two reads: saving none again
    // changes nothing, so no tab is told.
    const same = makeService({ policy: 'members', lockedPolicy: 'none' });
    await same.service.update(
      'ws-1',
      { approvalPolicy: 'none' },
      'u-owner',
      'OWNER',
    );
    expect(same.realtime.emit).not.toHaveBeenCalled();

    // And the other way: it was switched back on in between, so none is a
    // real change again.
    const moved = makeService({ policy: 'none', lockedPolicy: 'members' });
    await moved.service.update(
      'ws-1',
      { approvalPolicy: 'none' },
      'u-owner',
      'OWNER',
    );
    expect(moved.realtime.emit).toHaveBeenCalledWith(
      'ws-1',
      'approval.policy_changed',
      expect.objectContaining({ policy: 'none' }),
    );
  });

  it('tells open tabs before rescheduling reports, so a reports failure cannot skip it', async () => {
    const { service, timeline } = makeService();

    await service.update(
      'ws-1',
      { approvalPolicy: 'none', timezone: 'Asia/Karachi' },
      'u-owner',
      'OWNER',
    );

    expect(timeline).toEqual(['commit', 'emit', 'reports']);
  });

  it('a save without the policy takes no lock and opens no transaction', async () => {
    const { service, locks, transaction } = makeService();

    await service.update('ws-1', { name: 'Renamed' }, 'u-owner', 'OWNER');

    expect(locks).toEqual([]);
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe('WorkspaceService.update: only the owner changes the approval policy', () => {
  // Owner decision (review I3). Under `everyone` an admin is covered too:
  // without this an admin whose post was sent back could switch approvals
  // off and wipe their own request.
  async function refusal(p: Promise<unknown>) {
    try {
      await p;
    } catch (err) {
      expect(err).toBeInstanceOf(ForbiddenException);
      return (err as ForbiddenException).getResponse();
    }
    throw new Error('expected a 403');
  }

  const OWNER_ONLY = {
    statusCode: 403,
    error: 'Forbidden',
    code: 'APPROVAL_POLICY_OWNER_ONLY',
    message: 'Only the workspace owner can change approvals.',
  };

  it.each([
    ['members', 'none'],
    ['everyone', 'members'],
    ['none', 'everyone'],
  ] as const)(
    'an admin changing %s to %s is refused, and nothing is written or announced',
    async (from, to) => {
      const { service, writes, realtime } = makeService({
        cleared: 2,
        policy: from,
      });

      await expect(
        refusal(
          service.update(
            'ws-1',
            { approvalPolicy: to, name: 'Renamed' },
            'u-admin',
            'ADMIN',
          ),
        ),
      ).resolves.toEqual(OWNER_ONLY);
      // Not the policy, not the name, not a single cleared request.
      expect(writes).toEqual([]);
      expect(realtime.emit).not.toHaveBeenCalled();
    },
  );

  it('is decided against the stored policy read under the lock', async () => {
    // The read before the transaction says members; the committed value is
    // none, so an admin sending none is not a change.
    const { service, writes } = makeService({
      policy: 'members',
      lockedPolicy: 'none',
    });
    await service.update(
      'ws-1',
      { approvalPolicy: 'none', name: 'Renamed' },
      'u-admin',
      'ADMIN',
    );
    expect(writes.map((w) => w.table)).toContain(workspace);
  });

  it('with a time-zone move too, the refusal rolls the move back: nothing saved', async () => {
    const { service, writes } = makeService({ policy: 'members' });
    await expect(
      refusal(
        service.update(
          'ws-1',
          {
            approvalPolicy: 'none',
            timezone: 'Asia/Karachi',
            applyTimezoneToChannels: true,
          },
          'u-admin',
          'ADMIN',
        ),
      ),
    ).resolves.toEqual(OWNER_ONLY);
    expect(writes).toEqual([]);
  });

  it('an admin saving other fields with the same policy succeeds', async () => {
    // The settings form may send the whole object back.
    const { service, writes } = makeService({ policy: 'everyone' });
    await service.update(
      'ws-1',
      { approvalPolicy: 'everyone', name: 'Renamed' },
      'u-admin',
      'ADMIN',
    );
    expect(writes[0].set).toMatchObject({ name: 'Renamed' });
  });

  it('an admin saving without the policy succeeds', async () => {
    const { service, writes } = makeService();
    await service.update('ws-1', { name: 'Renamed' }, 'u-admin', 'ADMIN');
    expect(writes[0].set).toMatchObject({ name: 'Renamed' });
  });

  it.each(['OWNER', 'SUPER_ADMIN'] as const)('%s changes it', async (role) => {
    const { service, realtime } = makeService({ policy: 'members' });
    const res = await service.update(
      'ws-1',
      { approvalPolicy: 'everyone' },
      'u-1',
      role,
    );
    expect(res.workspace).toMatchObject({ approvalPolicy: 'everyone' });
    expect(realtime.emit).toHaveBeenCalledTimes(1);
  });

  it('a caller with no role (an internal call) cannot change it', async () => {
    const { service, writes } = makeService({ policy: 'members' });
    await expect(
      refusal(service.update('ws-1', { approvalPolicy: 'none' })),
    ).resolves.toEqual(OWNER_ONLY);
    expect(writes).toEqual([]);
  });
});
