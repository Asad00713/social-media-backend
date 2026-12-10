/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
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
        findFirst: jest.fn().mockResolvedValue(row),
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
    { isPlatformSuperAdmin: jest.fn().mockResolvedValue(false) } as any,
    notify as any,
    emitter as any,
    {
      user: jest.fn(async (id: string) =>
        id === OWNER ? { name: 'M Rehman', email: 'o@x.pk' } : null,
      ),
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
