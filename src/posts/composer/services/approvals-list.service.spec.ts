/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- the db double is loosely typed */
import { ForbiddenException } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import { posts } from '../../../drizzle/schema/posts.schema';
import { users } from '../../../drizzle/schema/users.schema';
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
function fakeDb(rows: Record<string, any>[]) {
  const wheres: unknown[] = [];
  const select = () => ({
    from: (table: unknown) => {
      const chain: any = {
        where: (w: unknown) => {
          if (table === posts) wheres.push(w);
          return chain;
        },
        orderBy: () => chain,
        limit: () => chain,
        then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
          Promise.resolve(table === users ? PEOPLE : rows).then(ok, bad),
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

function service(rows: Record<string, any>[]) {
  const { db, wheres } = fakeDb(rows);
  return { svc: new ApprovalsListService(db as any), wheres };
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

  it('refuses a caller without posts:approve', async () => {
    const { svc } = service([awaitingRow()]);
    await expect(svc.list(WS, 'u-x', 'MEMBER')).rejects.toBeInstanceOf(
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
