/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- the db double is loosely typed */
import { ForbiddenException } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import { posts } from '../../../drizzle/schema/posts.schema';
import { users } from '../../../drizzle/schema/users.schema';
import {
  workspace,
  type ApprovalPolicy,
} from '../../../drizzle/schema/workspace.schema';
import { contentFingerprint } from '../../lib/draft-approval';
import { ApprovalsListService } from './approvals-list.service';

const WS = '11111111-1111-4111-8111-111111111111';
const POST = '22222222-2222-4222-8222-222222222222';
const AUTHOR = 'u-author';
const APPROVER = 'u-approver';

const PEOPLE = [
  { id: AUTHOR, name: 'Ali Raza', email: 'ali@example.test' },
  { id: APPROVER, name: 'Sana Noor', email: 'sana@example.test' },
];

/**
 * A select chain resolving to the rows registered for its table, recording
 * the SQL the posts query filtered with. The tests assert on that SQL
 * because asserting on the returned rows alone would pass on a service that
 * read every workspace's drafts and filtered them in JS afterwards.
 */
function fakeDb(rows: Record<string, any>[], policy: ApprovalPolicy) {
  const wheres: unknown[] = [];
  const select = () => ({
    from: (table: unknown) => {
      // The people read answers only the ids it asked for, like the real
      // `inArray`: a person the service forgot to look up comes back missing.
      let askedFor: unknown[] = [];
      const chain: any = {
        where: (w: unknown) => {
          if (table === posts) wheres.push(w);
          if (table === users) {
            askedFor = new PgDialect().sqlToQuery(w as never).params;
          }
          return chain;
        },
        orderBy: () => chain,
        limit: () => chain,
        then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
          Promise.resolve(
            table === users
              ? PEOPLE.filter((p) => askedFor.includes(p.id))
              : table === workspace
                ? [{ approvalPolicy: policy }]
                : rows,
          ).then(ok, bad),
      };
      return chain;
    },
  });
  return { db: { select }, wheres };
}

/**
 * The posts query's WHERE as real SQL.
 *
 * Rendered through the dialect rather than by walking the condition object:
 * a Drizzle column carries a reference to its whole table, so a generic walk
 * reaches every column name in `posts` and reports `workspace_id` and
 * `deleted_at` as present for ANY filter at all — including one that only
 * tested `metadata`. Three assertions here passed that way before this was
 * rendered properly, and dropping either filter from the service did not
 * fail them.
 */
function filterSql(wheres: unknown[]): string {
  const dialect = new PgDialect();
  return wheres
    .map((w) => dialect.sqlToQuery(w as never).sql)
    .join(' ')
    .toLowerCase();
}

const CONTENT = {
  content: 'Launch day',
  mediaItems: [],
  platformContent: {},
  targets: [{ channelId: 'c1' }],
};

function row(over: Record<string, any> = {}): Record<string, any> {
  return {
    id: POST,
    createdById: AUTHOR,
    scheduledAt: null,
    status: 'draft',
    ...CONTENT,
    metadata: {},
    ...over,
  };
}

/** A row carrying a request only: nobody has answered it yet. */
function awaitingRow(over: Record<string, any> = {}) {
  return row({
    metadata: {
      approval: {
        required: true,
        requestedById: AUTHOR,
        requestedAt: '2026-11-28T09:00:00.000Z',
      },
    },
    ...over,
  });
}

/** A row whose grant covers exactly its current content. */
function approvedRow(over: Record<string, any> = {}) {
  const r = row(over);
  const approval: Record<string, unknown> = {
    required: true,
    requestedById: AUTHOR,
    requestedAt: '2026-11-28T09:00:00.000Z',
    approvedById: APPROVER,
    approvedAt: '2026-11-28T10:00:00.000Z',
  };
  r.metadata = { approval };
  // Fingerprint the row as it now stands, including its metadata, the way
  // contentFingerprint is called everywhere else.
  approval.approvedFingerprint = contentFingerprint(r as any);
  return r;
}

/** A request an approver sent back with a reason, waiting on the author. */
function sentBackRow(rejectedById: string) {
  return awaitingRow({
    metadata: {
      approval: {
        required: true,
        requestedById: AUTHOR,
        requestedAt: '2026-11-28T09:00:00.000Z',
        rejectedById,
        rejectedAt: '2026-11-28T11:00:00.000Z',
        rejectionReason: 'Add the disclaimer',
      },
    },
  });
}

function service(
  rows: Record<string, any>[],
  policy: ApprovalPolicy = 'members',
) {
  const { db, wheres } = fakeDb(rows, policy);
  return { svc: new ApprovalsListService(db as any), wheres };
}

/** The posts query's WHERE as real SQL with its parameters. */
function filterQuery(wheres: unknown[]): { sql: string; params: unknown[] } {
  const dialect = new PgDialect();
  const rendered = wheres.map((w) => dialect.sqlToQuery(w as never));
  return {
    sql: rendered.map((r) => r.sql).join(' '),
    params: rendered.flatMap((r) => r.params),
  };
}

describe('ApprovalsListService', () => {
  it('returns only drafts carrying an approval request', async () => {
    const { svc } = service([awaitingRow(), row({ id: 'no-approval' })]);
    const list = await svc.list(WS, APPROVER, 'ADMIN');
    expect(list.awaiting.map((i) => i.postId)).toEqual([POST]);
    expect(list.rejected).toEqual([]);
    expect(list.approved).toEqual([]);
  });

  it('filters by workspace, status and soft-delete in the query, not in JS', async () => {
    const { svc, wheres } = service([awaitingRow()]);
    await svc.list(WS, APPROVER, 'ADMIN');
    const sql = filterSql(wheres);
    // Each filter is asserted with its operator, not by column name alone:
    // the column name appears in the rendered SQL of any filter that merely
    // selects it, which is how a bare `toContain('deleted_at')` passed on a
    // service that had no soft-delete filter.
    expect(sql).toContain('"posts"."workspace_id" = ');
    expect(sql).toContain('"posts"."status" = ');
    expect(sql).toContain('"posts"."deleted_at" is null');
    // Not a correctness filter — readApproval() decides that again in JS —
    // but it keeps the query off every draft in the workspace, so it is
    // pinned here rather than left to be dropped silently.
    expect(sql).toContain(`"posts"."metadata" ? 'approval'`);
  });

  it('buckets a granted-then-edited draft as awaiting, with stale true', async () => {
    const edited = approvedRow();
    edited.content = 'Launch day, now with a typo fixed';
    const { svc } = service([edited]);
    const list = await svc.list(WS, APPROVER, 'ADMIN');
    expect(list.approved).toEqual([]);
    expect(list.awaiting).toHaveLength(1);
    expect(list.awaiting[0].stale).toBe(true);
    expect(list.awaiting[0].state).toBe('pending');
  });

  it('buckets an untouched grant as approved, not stale', async () => {
    const { svc } = service([approvedRow()]);
    const list = await svc.list(WS, APPROVER, 'ADMIN');
    expect(list.awaiting).toEqual([]);
    expect(list.approved).toHaveLength(1);
    expect(list.approved[0].stale).toBe(false);
    expect(list.approved[0].state).toBe('approved');
  });

  it('says who approved an approved draft, and when', async () => {
    const { svc } = service([approvedRow()]);
    const list = await svc.list(WS, AUTHOR, 'ADMIN');
    expect(list.approved[0].approvedBy).toEqual({
      id: APPROVER,
      name: 'Sana Noor',
    });
    expect(list.approved[0].approvedAt).toBe('2026-11-28T10:00:00.000Z');
  });

  it('carries no approver on a waiting draft, even one whose grant an edit voided', async () => {
    const edited = approvedRow();
    edited.content = 'Launch day, edited after the grant';
    const { svc } = service([awaitingRow({ id: 'p2' }), edited]);
    const list = await svc.list(WS, APPROVER, 'ADMIN');
    for (const item of list.awaiting) {
      expect(item.approvedBy).toBeNull();
      expect(item.approvedAt).toBeNull();
    }
  });

  it('buckets a sent-back draft as rejected, with the reason', async () => {
    const { svc } = service([
      awaitingRow({
        metadata: {
          approval: {
            required: true,
            requestedById: AUTHOR,
            requestedAt: '2026-11-28T09:00:00.000Z',
            rejectedById: APPROVER,
            rejectedAt: '2026-11-28T11:00:00.000Z',
            rejectionReason: 'Add the disclaimer',
          },
        },
      }),
    ]);
    const list = await svc.list(WS, APPROVER, 'ADMIN');
    expect(list.awaiting).toEqual([]);
    expect(list.rejected).toHaveLength(1);
    expect(list.rejected[0].rejectionReason).toBe('Add the disclaimer');
    expect(list.rejected[0].rejectedAt).toBe('2026-11-28T11:00:00.000Z');
  });

  it('says who sent a draft back, by name', async () => {
    const { svc } = service([sentBackRow(APPROVER)]);
    const list = await svc.list(WS, AUTHOR, 'MEMBER');
    expect(list.rejected[0].rejectedBy).toEqual({
      id: APPROVER,
      name: 'Sana Noor',
    });
  });

  it('names a sent-back draft whose rejecter account is gone with a null name', async () => {
    const { svc } = service([sentBackRow('u-gone')]);
    const list = await svc.list(WS, APPROVER, 'ADMIN');
    expect(list.rejected[0].rejectedBy).toEqual({ id: 'u-gone', name: null });
  });

  it('carries no rejecter on an approved draft or a pending one never sent back', async () => {
    // Approved over an old rejection: the grant wins, so the rejection - and
    // who made it - is not shown, exactly as rejectedAt is not.
    const regranted = approvedRow({ id: 'p-regranted' });
    // `approval` never counts toward the fingerprint, so the grant holds.
    const { approval } = regranted.metadata as {
      approval: Record<string, unknown>;
    };
    regranted.metadata = {
      approval: {
        ...approval,
        rejectedById: APPROVER,
        rejectedAt: '2026-11-28T09:30:00.000Z',
      },
    };
    const { svc } = service([
      approvedRow({ id: 'p-approved' }),
      regranted,
      awaitingRow({ id: 'p-pending' }),
    ]);
    const list = await svc.list(WS, APPROVER, 'ADMIN');
    expect(list.approved.map((i) => [i.postId, i.rejectedBy])).toEqual([
      ['p-approved', null],
      ['p-regranted', null],
    ]);
    expect(list.awaiting.map((i) => [i.postId, i.rejectedBy])).toEqual([
      ['p-pending', null],
    ]);
  });

  it('sets canApprove false on the requester own request, true for anyone else', async () => {
    const { svc } = service([awaitingRow()]);
    const mine = await svc.list(WS, AUTHOR, 'ADMIN');
    expect(mine.awaiting[0].canApprove).toBe(false);
    const theirs = await svc.list(WS, APPROVER, 'ADMIN');
    expect(theirs.awaiting[0].canApprove).toBe(true);
  });

  it('names the author, and resolves a deleted account to null', async () => {
    const { svc } = service([
      awaitingRow(),
      awaitingRow({ id: 'p2', createdById: 'u-gone' }),
    ]);
    const list = await svc.list(WS, APPROVER, 'ADMIN');
    const byId = new Map(list.awaiting.map((i) => [i.postId, i]));
    expect(byId.get(POST)!.author).toEqual({ id: AUTHOR, name: 'Ali Raza' });
    expect(byId.get('p2')!.author).toEqual({ id: 'u-gone', name: null });
  });

  it('refuses a caller who cannot draft (a Viewer)', async () => {
    const { svc } = service([awaitingRow()]);
    await expect(svc.list(WS, 'u-x', 'GUEST')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('carries a preview and the scheduled time through', async () => {
    const { svc } = service([
      awaitingRow({ scheduledAt: new Date('2026-12-01T08:00:00.000Z') }),
    ]);
    const list = await svc.list(WS, APPROVER, 'ADMIN');
    expect(list.awaiting[0].preview).toContain('Launch day');
    expect(list.awaiting[0].scheduledAt).toBe('2026-12-01T08:00:00.000Z');
  });
});

describe('ApprovalsListService scope', () => {
  const MEMBER = 'u-member';

  it('gives an approver the whole board, scope all', async () => {
    const { svc, wheres } = service([awaitingRow()]);
    const list = await svc.list(WS, APPROVER, 'ADMIN');
    expect(list.scope).toBe('all');
    expect(list.approvalsOff).toBe(false);
    expect(list.awaiting.map((i) => i.postId)).toEqual([POST]);
    // Nobody's requests are filtered out of an approver's board.
    expect(filterQuery(wheres).sql).not.toContain('"posts"."created_by_id"');
  });

  it('gives the owner and a platform super admin the whole board too', async () => {
    for (const role of ['OWNER', 'SUPER_ADMIN'] as const) {
      const { svc } = service([awaitingRow()]);
      expect((await svc.list(WS, APPROVER, role)).scope).toBe('all');
    }
  });

  it('gives a member only what they asked for or wrote, scope mine, in the query', async () => {
    const { svc, wheres } = service([awaitingRow({ createdById: MEMBER })]);
    const list = await svc.list(WS, MEMBER, 'MEMBER');
    expect(list.scope).toBe('mine');
    expect(list.approvalsOff).toBe(false);
    expect(list.awaiting.map((i) => i.postId)).toEqual([POST]);

    // In the SQL, not in JS: a JS filter would still read every draft in
    // the workspace. Either one makes it theirs - `or`, never `and`, or a
    // draft an admin asked about for them (or one they asked about on a
    // teammate's draft) would vanish from their own tab.
    const { sql, params } = filterQuery(wheres);
    expect(sql).toMatch(
      /\("posts"\."created_by_id" = \$(\d+) or "posts"\."metadata" -> 'approval' ->> 'requestedById' = \$(\d+)\)/,
    );
    const [, createdParam, requestedParam] = sql.match(
      /"posts"\."created_by_id" = \$(\d+) or "posts"\."metadata" -> 'approval' ->> 'requestedById' = \$(\d+)/,
    )!;
    expect(params[Number(createdParam) - 1]).toBe(MEMBER);
    expect(params[Number(requestedParam) - 1]).toBe(MEMBER);
    // Still the same workspace, status and soft-delete filters.
    expect(sql).toContain('"posts"."workspace_id" = ');
    expect(sql).toContain('"posts"."deleted_at" is null');
  });

  it('keeps the same three buckets and item shape for a member', async () => {
    const rejected = awaitingRow({
      id: 'p-rejected',
      createdById: MEMBER,
      metadata: {
        approval: {
          required: true,
          requestedById: MEMBER,
          requestedAt: '2026-11-28T09:00:00.000Z',
          rejectedById: APPROVER,
          rejectedAt: '2026-11-28T11:00:00.000Z',
          rejectionReason: 'Add the disclaimer',
        },
      },
    });
    const approved = approvedRow({ id: 'p-approved', createdById: MEMBER });
    const { svc } = service([
      awaitingRow({ id: 'p-awaiting', createdById: MEMBER }),
      rejected,
      approved,
    ]);
    const list = await svc.list(WS, MEMBER, 'MEMBER');
    expect(list.awaiting.map((i) => i.postId)).toEqual(['p-awaiting']);
    expect(list.rejected.map((i) => i.postId)).toEqual(['p-rejected']);
    expect(list.rejected[0].rejectionReason).toBe('Add the disclaimer');
    expect(list.approved.map((i) => i.postId)).toEqual(['p-approved']);
    expect(Object.keys(list.awaiting[0]).sort()).toEqual(
      [
        'postId',
        'preview',
        'author',
        'requestedAt',
        'scheduledAt',
        'state',
        'rejectedAt',
        'rejectionReason',
        'approvedBy',
        'approvedAt',
        'rejectedBy',
        'canApprove',
        'stale',
      ].sort(),
    );
  });

  it('never offers a member Approve, even on a draft someone else asked about', async () => {
    // An admin asked for approval on the member's draft: the member did not
    // request it, so the self-approval rule alone would say yes.
    const { svc } = service([
      awaitingRow({
        createdById: MEMBER,
        metadata: {
          approval: {
            required: true,
            requestedById: APPROVER,
            requestedAt: '2026-11-28T09:00:00.000Z',
          },
        },
      }),
    ]);
    const list = await svc.list(WS, MEMBER, 'MEMBER');
    expect(list.awaiting[0].canApprove).toBe(false);
  });

  it.each(['ADMIN', 'MEMBER'] as const)(
    'answers approvalsOff and three empty buckets to a %s when the policy is none',
    async (role) => {
      const { svc, wheres } = service(
        [awaitingRow(), approvedRow({ id: 'p2' })],
        'none',
      );
      const list = await svc.list(
        WS,
        role === 'ADMIN' ? APPROVER : MEMBER,
        role,
      );
      expect(list).toEqual({
        scope: role === 'ADMIN' ? 'all' : 'mine',
        approvalsOff: true,
        awaiting: [],
        rejected: [],
        approved: [],
      });
      // Nothing to read: approvals do not exist in this workspace.
      expect(wheres).toEqual([]);
    },
  );

  it('answers approvalsOff false under everyone', async () => {
    const { svc } = service([awaitingRow()], 'everyone');
    expect((await svc.list(WS, APPROVER, 'ADMIN')).approvalsOff).toBe(false);
  });
});

describe('ApprovalsListService.pendingCount', () => {
  const rejectedRow = (id: string) =>
    awaitingRow({
      id,
      metadata: {
        approval: {
          required: true,
          requestedById: AUTHOR,
          requestedAt: '2026-11-28T09:00:00.000Z',
          rejectedById: APPROVER,
          rejectedAt: '2026-11-28T11:00:00.000Z',
          rejectionReason: 'Fix it',
        },
      },
    });

  it('counts awaiting and sent back, never approved', async () => {
    const edited = approvedRow({ id: 'p-stale' });
    edited.content = 'Edited after the grant';
    const { svc } = service([
      awaitingRow({ id: 'p-awaiting' }),
      // Approved, then edited: it needs an approver again, like the board's
      // awaiting bucket says.
      edited,
      rejectedRow('p-rejected'),
      approvedRow({ id: 'p-approved' }),
      approvedRow({ id: 'p-approved-2' }),
      row({ id: 'p-plain' }),
    ]);
    await expect(svc.pendingCount(WS, 'OWNER')).resolves.toEqual({
      pending: 3,
    });
  });

  it('reads the same rows as the board: this workspace, drafts, live, with a request', async () => {
    const { svc, wheres } = service([awaitingRow()]);
    await svc.pendingCount(WS, 'OWNER');
    const { sql, params } = filterQuery(wheres);
    expect(sql).toContain('"posts"."workspace_id" = ');
    expect(params).toContain(WS);
    expect(sql).toContain('"posts"."status" = ');
    expect(sql).toContain('"posts"."deleted_at" is null');
    expect(sql).toContain(`"posts"."metadata" ? 'approval'`);
  });

  it('is zero for a workspace with nothing waiting', async () => {
    const { svc } = service([approvedRow()]);
    await expect(svc.pendingCount(WS, 'OWNER')).resolves.toEqual({
      pending: 0,
    });
  });

  it.each(['ADMIN', 'MEMBER'] as const)(
    'refuses a caller who cannot change the policy (%s): only the owner can',
    async (role) => {
      const { svc } = service([awaitingRow()]);
      await expect(svc.pendingCount(WS, role)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    },
  );

  it('answers a platform super admin', async () => {
    const { svc } = service([awaitingRow()]);
    await expect(svc.pendingCount(WS, 'SUPER_ADMIN')).resolves.toEqual({
      pending: 1,
    });
  });
});
