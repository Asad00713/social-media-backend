/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { AppLinks } from '../email/links/app-links';
import { WorkspaceMembersService } from './workspace-members.service';

/**
 * QA #28: the owner's own email, an existing member and a pending invite are
 * skipped by a batch anyway, so they are set aside BEFORE the seats are
 * counted. A batch must never fail with SEAT_LIMIT_EXCEEDED because of them,
 * and each skipped row says why (a code the invite dialog reads).
 */

/** The string parameters of a drizzle `where` (Param values), no columns. */
function stringsIn(node: any, out: string[] = []): string[] {
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node.queryChunks)) {
    for (const c of node.queryChunks) stringsIn(c, out);
  }
  if (typeof node.value === 'string') out.push(node.value);
  return out;
}

const OWNER = { id: 'owner1', email: 'Owner@Acme.pk' };
const MEMBER = { id: 'm1', email: 'sara@acme.pk' };
const PENDING_EMAIL = 'ali@acme.pk';

function make(opts: { membersLimit: number; membersCount: number }) {
  const inserted: Record<string, unknown>[] = [];
  const db: any = {
    execute: jest.fn(async () => undefined),
    query: {
      workspace: {
        findFirst: jest.fn(async () => ({
          id: 'ws1',
          ownerId: OWNER.id,
          name: 'Acme',
        })),
      },
      users: {
        findFirst: jest.fn(async ({ where }: any) => {
          const s = stringsIn(where);
          if (s.includes(OWNER.id)) return OWNER;
          if (s.includes(MEMBER.email)) return MEMBER;
          return undefined;
        }),
      },
      workspaceInvitation: {
        findFirst: jest.fn(async ({ where }: any) => {
          const s = stringsIn(where);
          if (s.includes('ACCEPTED') && s.includes(MEMBER.id)) {
            return { id: 'acc', status: 'ACCEPTED' };
          }
          if (s.includes('PENDING') && s.includes(PENDING_EMAIL)) {
            return { id: 'pend', status: 'PENDING' };
          }
          return undefined;
        }),
        // The pending invite holds a seat already.
        findMany: jest.fn(async () => [
          { email: PENDING_EMAIL, role: 'MEMBER' },
        ]),
      },
    },
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserted.push(v);
        return {
          returning: async () => [
            {
              id: 'inv-' + String(v.email),
              token: 'tok',
              expiresAt: new Date(Date.now() + 86_400_000),
              userId: null,
              ...v,
            },
          ],
        };
      },
    }),
    select: () => ({
      from: () => ({ where: async () => [{ count: 0 }] }),
    }),
  };
  db.transaction = (fn: (tx: unknown) => unknown) => fn(db);
  const usage = {
    getWorkspaceUsage: jest.fn(async () => ({
      membersLimit: opts.membersLimit,
      membersCount: opts.membersCount,
    })),
  };
  const svc = new WorkspaceMembersService(
    db,
    usage as any,
    { enqueue: jest.fn(async () => undefined) } as any,
    {} as any,
    { isPlatformSuperAdmin: jest.fn(async () => false) } as any,
    { notify: jest.fn(async () => undefined) } as any,
    {} as any,
    {
      user: jest.fn(async () => ({ name: 'Owner', email: OWNER.email })),
      displayName: () => 'Owner',
    } as any,
    new AppLinks({ get: () => undefined } as unknown as ConfigService),
  );
  // The email is best-effort and not what this spec is about.
  jest
    .spyOn(svc as any, 'sendInvitationEmail')
    .mockResolvedValue(undefined);
  return { svc, inserted };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('WorkspaceMembersService.batchInvite sets skipped emails aside before counting seats', () => {
  it('one free seat, one new email among the owner, a member, a pending invite and a repeat: invites it', async () => {
    // limit 3 - (1 member + 1 pending) = 1 free seat.
    const { svc, inserted } = make({ membersLimit: 3, membersCount: 1 });
    const { results } = await svc.batchInvite(
      'ws1',
      [
        { email: 'owner@acme.pk', role: 'MEMBER' },
        { email: 'SARA@acme.pk', role: 'MEMBER' },
        { email: PENDING_EMAIL, role: 'ADMIN' },
        { email: 'new@acme.pk', role: 'MEMBER' },
        { email: 'New@Acme.pk', role: 'MEMBER' },
      ],
      OWNER.id,
    );

    expect(results).toEqual([
      {
        email: 'owner@acme.pk',
        status: 'skipped',
        code: 'IS_OWNER',
        reason: 'User is already the workspace owner',
      },
      {
        email: 'SARA@acme.pk',
        status: 'skipped',
        code: 'ALREADY_MEMBER',
        reason: 'User is already a member of this workspace',
      },
      {
        email: PENDING_EMAIL,
        status: 'skipped',
        code: 'ALREADY_INVITED',
        reason: 'An invitation has already been sent to this email',
      },
      {
        email: 'new@acme.pk',
        status: 'invited',
        invitationId: 'inv-new@acme.pk',
      },
      {
        email: 'New@Acme.pk',
        status: 'skipped',
        code: 'DUPLICATE_IN_BATCH',
        reason: 'This email is in the list more than once',
      },
    ]);
    expect(inserted.map((r) => r.email)).toEqual(['new@acme.pk']);
  });

  it('a batch of only skipped emails on a full workspace is not refused for seats', async () => {
    const { svc, inserted } = make({ membersLimit: 2, membersCount: 1 });
    const { results } = await svc.batchInvite(
      'ws1',
      [
        { email: 'owner@acme.pk', role: 'MEMBER' },
        { email: 'sara@acme.pk', role: 'MEMBER' },
      ],
      OWNER.id,
    );
    expect(results.map((r) => r.code)).toEqual(['IS_OWNER', 'ALREADY_MEMBER']);
    expect(inserted).toEqual([]);
  });

  it('still refuses the batch when the new emails alone need more seats than are free', async () => {
    const { svc, inserted } = make({ membersLimit: 3, membersCount: 1 });
    await expect(
      svc.batchInvite(
        'ws1',
        [
          { email: 'sara@acme.pk', role: 'MEMBER' },
          { email: 'a@acme.pk', role: 'MEMBER' },
          { email: 'b@acme.pk', role: 'MEMBER' },
        ],
        OWNER.id,
      ),
    ).rejects.toMatchObject({
      response: {
        code: 'SEAT_LIMIT_EXCEEDED',
        message: 'SEAT_LIMIT_EXCEEDED: 1 seat(s) left, 2 requested',
      },
    });
    expect(inserted).toEqual([]);
  });
});
