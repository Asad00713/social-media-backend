/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
import type { ConfigService } from '@nestjs/config';
import { AppLinks } from 'src/email/links/app-links';
import { WorkspaceMembersService } from './workspace-members.service';

/**
 * QA #30: when a member's role changes, that member is told (bell, pushed
 * live over the /notifications socket by the emitter), after the change
 * commits and never at the cost of the change itself.
 */
const WS = '11111111-1111-4111-8111-111111111111';
const OWNER = 'owner-user';
const MEMBER_USER = 'member-user';
/** An ADMIN member of the workspace who never set a name. */
const NAMELESS_ADMIN = 'admin-user';
/** Platform staff: may change roles, is not a member of the workspace. */
const STAFF = 'staff-user';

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

function make(currentRole: string, opts: { updateMatches?: boolean } = {}) {
  const row = {
    id: 'm1',
    workspaceId: WS,
    userId: MEMBER_USER,
    status: 'ACCEPTED',
    role: currentRole,
    token: 'secret',
  };
  const db: any = {
    query: {
      workspace: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: WS, ownerId: OWNER, name: 'Acme' }),
      },
      workspaceInvitation: {
        // Answers by what the query asks for: the member being changed (by
        // its row id), the nameless ADMIN's membership, else nothing.
        findFirst: jest.fn(async ({ where }: any) => {
          const s = stringsIn(where);
          if (s.includes('m1')) return row;
          if (s.includes(NAMELESS_ADMIN)) {
            return {
              id: 'a1',
              workspaceId: WS,
              userId: NAMELESS_ADMIN,
              status: 'ACCEPTED',
              role: 'ADMIN',
            };
          }
          return undefined;
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    },
    update: () => ({
      set: (set: any) => ({
        where: () => ({
          returning: async () =>
            opts.updateMatches === false ? [] : [{ ...row, ...set }],
        }),
      }),
    }),
    execute: jest.fn().mockResolvedValue(undefined),
    select: () => ({
      from: () => ({ where: () => Promise.resolve([{ count: 0 }]) }),
    }),
  };
  db.transaction = (fn: (tx: unknown) => unknown) => fn(db);
  const usage = {
    getWorkspaceUsage: jest
      .fn()
      .mockResolvedValue({ membersLimit: 10, membersCount: 1 }),
    incrementMemberCount: jest.fn().mockResolvedValue(undefined),
    decrementMemberCount: jest.fn().mockResolvedValue(undefined),
  };
  // NotifyService runs the bell the way the real one does (it never throws).
  const notify = {
    notify: jest.fn(async (input: any) => {
      await input.bell?.();
    }),
  };
  const emitter = { roleChanged: jest.fn().mockResolvedValue(undefined) };
  const svc = new WorkspaceMembersService(
    db,
    usage as any,
    {} as any,
    {} as any,
    {
      isPlatformSuperAdmin: jest.fn(async (id: string) => id === STAFF),
    } as any,
    notify as any,
    emitter as any,
    {
      user: jest.fn(async (id: string) => {
        if (id === OWNER) return { name: 'M Rehman', email: 'o@x.pk' };
        if (id === NAMELESS_ADMIN) return { name: null, email: 'admin@x.pk' };
        if (id === STAFF) {
          return { name: 'Schedura Support', email: 'staff@schedura.ai' };
        }
        return null;
      }),
      displayName: (u: { name?: string | null; email: string }) =>
        u.name ?? u.email,
    } as any,
    new AppLinks({ get: () => undefined } as unknown as ConfigService),
  );
  return { svc, notify, emitter };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('WorkspaceMembersService.updateMemberRole tells the member', () => {
  it('a MEMBER made an ADMIN gets role_changed with the new and old role', async () => {
    const h = make('MEMBER');
    await h.svc.updateMemberRole(WS, 'm1', { role: 'ADMIN' } as any, OWNER);
    await settle();
    expect(h.notify.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: MEMBER_USER,
        workspaceId: WS,
        event: null,
      }),
    );
    expect(h.emitter.roleChanged).toHaveBeenCalledWith(MEMBER_USER, {
      workspaceId: WS,
      workspaceName: 'Acme',
      role: 'ADMIN',
      previousRole: 'MEMBER',
      changedByName: 'M Rehman',
    });
  });

  it('platform staff who are not in the workspace are never named (no name, no email)', async () => {
    const h = make('MEMBER');
    await h.svc.updateMemberRole(WS, 'm1', { role: 'ADMIN' } as any, STAFF);
    await settle();
    expect(h.emitter.roleChanged).toHaveBeenCalledTimes(1);
    const args = h.emitter.roleChanged.mock.calls[0][1];
    expect(args).toEqual({
      workspaceId: WS,
      workspaceName: 'Acme',
      role: 'ADMIN',
      previousRole: 'MEMBER',
    });
    expect(args).not.toHaveProperty('changedByName');
  });

  it('a member who set no name is not named by their email', async () => {
    const h = make('MEMBER');
    await h.svc.updateMemberRole(
      WS,
      'm1',
      { role: 'GUEST' } as any,
      NAMELESS_ADMIN,
    );
    await settle();
    expect(h.emitter.roleChanged).toHaveBeenCalledTimes(1);
    const args = h.emitter.roleChanged.mock.calls[0][1];
    expect(args).not.toHaveProperty('changedByName');
    expect(JSON.stringify(args)).not.toContain('admin@x.pk');
  });

  it('setting the role a member already has tells nobody', async () => {
    const h = make('ADMIN');
    await h.svc.updateMemberRole(WS, 'm1', { role: 'ADMIN' } as any, OWNER);
    await settle();
    expect(h.emitter.roleChanged).not.toHaveBeenCalled();
  });

  it('a change that did not land (row changed meanwhile) tells nobody', async () => {
    const h = make('MEMBER', { updateMatches: false });
    await expect(
      h.svc.updateMemberRole(WS, 'm1', { role: 'ADMIN' } as any, OWNER),
    ).rejects.toBeDefined();
    await settle();
    expect(h.emitter.roleChanged).not.toHaveBeenCalled();
  });

  it('a failing notification does not fail the role change', async () => {
    const h = make('MEMBER');
    h.notify.notify.mockRejectedValue(new Error('socket down'));
    await expect(
      h.svc.updateMemberRole(WS, 'm1', { role: 'ADMIN' } as any, OWNER),
    ).resolves.toMatchObject({ role: 'ADMIN' });
  });
});
