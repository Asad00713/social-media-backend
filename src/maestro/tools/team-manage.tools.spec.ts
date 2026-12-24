import { NotFoundException } from '@nestjs/common';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { gateTools } from './capability-gate';
import { isConfirmCard, type ConfirmCard } from './confirm';
import { policyFor } from './tool-policy';
import {
  assertMayManageRole,
  createTeamManageTools,
  type TeamManageDeps,
} from './team-manage.tools';

const SECRET = 'SECRET-TOKEN-0123456789abcdef';
const JOIN_URL = 'https://app.schedura.ai/join/abcd1234';

const OWNER: ToolContext = { userId: 'u1', workspaceId: 'ws-1', role: 'OWNER' };
const ADMIN: ToolContext = { userId: 'u1', workspaceId: 'ws-1', role: 'ADMIN' };

function member(id: string, role: string, userId: string, name: string) {
  return {
    id,
    role,
    userId,
    email: `${name.toLowerCase()}@x.test`,
    token: SECRET,
    user: { id: userId, name, email: `${name.toLowerCase()}@x.test` },
    lastActiveAt: null,
  };
}

function setup() {
  const deps = {
    members: {
      getMembers: jest.fn().mockResolvedValue({
        owner: {
          id: 'o1',
          name: 'Olive',
          email: 'o@x.test',
          lastActiveAt: null,
        },
        members: [
          member('m-admin', 'ADMIN', 'u-admin', 'Ada'),
          member('m-mem', 'MEMBER', 'u-mem', 'Max'),
          member('m-self', 'ADMIN', 'u1', 'Me'),
        ],
        totalMembers: 4,
      }),
      getPendingInvitations: jest.fn().mockResolvedValue([
        {
          id: 'i1',
          email: 'p@x.test',
          role: 'MEMBER',
          status: 'PENDING',
          expiresAt: new Date('2027-01-01'),
          token: SECRET,
          invitedByName: 'Olive',
          acceptUrl: `https://app.schedura.ai/invite/accept?token=${SECRET}`,
        },
      ]),
      inviteMember: jest.fn().mockResolvedValue({
        message: 'Invitation sent successfully',
        invitation: {
          id: 'i2',
          email: 'new@x.test',
          role: 'MEMBER',
          expiresAt: new Date('2027-01-01'),
          token: SECRET,
          url: `https://app.schedura.ai/invite/accept?token=${SECRET}`,
        },
      }),
      updateMemberRole: jest.fn().mockResolvedValue({}),
      removeMember: jest.fn().mockResolvedValue({}),
      resendInvitation: jest.fn().mockResolvedValue({
        id: 'i1',
        email: 'p@x.test',
        role: 'MEMBER',
        status: 'PENDING',
        expiresAt: new Date('2027-01-08'),
        token: SECRET,
        invitedByName: 'Olive',
      }),
      cancelInvitation: jest.fn().mockResolvedValue({ message: 'ok' }),
      restoreMember: jest.fn().mockResolvedValue({
        member: {
          id: 'm-mem',
          email: 'max@x.test',
          role: 'MEMBER',
          token: SECRET,
        },
      }),
      getMyInvitations: jest.fn().mockResolvedValue([
        {
          id: 'inv-1',
          token: SECRET,
          role: 'MEMBER',
          expiresAt: new Date('2027-01-01'),
          workspace: { id: 'ws-2', name: 'Other' },
          inviter: { name: 'Bo' },
        },
      ]),
      acceptInvitation: jest.fn().mockResolvedValue({
        workspace: {
          id: 'ws-2',
          name: 'Other',
          maestroAnthropicKey: 'enc:key',
          inviteLinkCode: 'abcd1234',
        },
      }),
      rejectInvitation: jest.fn().mockResolvedValue({}),
    },
    inviteLinks: {
      get: jest.fn().mockResolvedValue({ enabled: true, url: JOIN_URL }),
    },
  } satisfies TeamManageDeps;
  const [team, mine] = createTeamManageTools(deps as unknown as TeamManageDeps);
  return { deps, team, mine };
}

/** Gate the tool with every capability granted and confirmation OFF. */
function gated(tool: AgentToolDefinition, allowed?: string[]) {
  return gateTools([tool], {
    access: {
      assertCan: jest.fn(async (_w: string, _u: string, cap: string) => {
        if (allowed && !allowed.includes(cap)) throw new NotFoundException();
        return 'OWNER' as const;
      }),
    },
    confirmBeforeSend: false,
  })[0].handler;
}

function noSecrets(value: unknown) {
  const text = JSON.stringify(value);
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain('abcd1234');
  expect(text).not.toMatch(/https?:\/\//);
  expect(text).not.toMatch(/token|inviteLinkCode|maestroAnthropicKey/i);
}

describe('team_manage policy', () => {
  const { team, mine } = setup();
  const p = (action: string) => policyFor(team.policy!, { action });

  it('reads members with team:view, invitations and the link with team:manage (the REST guards)', () => {
    expect(p('list_members')).toEqual({ access: 'team:view', risk: 'R0' });
    expect(p('list_invites')).toEqual({ access: 'team:manage', risk: 'R0' });
    expect(p('invite_link_status')).toEqual({
      access: 'team:manage',
      risk: 'R0',
    });
  });

  it.each(['invite', 'change_role', 'remove_member'])(
    '%s is R2, always confirmed, approved in the web app only',
    (action) => {
      expect(p(action)).toMatchObject({
        access: 'team:manage',
        risk: 'R2',
        alwaysConfirm: true,
        bridge: 'web-only',
      });
      expect(typeof (p(action).confirmAsync ?? p(action).confirm)).toBe(
        'function',
      );
    },
  );

  it.each(['resend_invite', 'revoke_invite', 'restore_member'])(
    '%s is R1 team:manage',
    (action) => {
      expect(p(action)).toEqual({ access: 'team:manage', risk: 'R1' });
    },
  );

  it('an unknown action is held to the strictest right', () => {
    expect(p('promote_to_owner')).toMatchObject({
      access: 'team:manage',
      risk: 'R2',
    });
  });

  it('my_invitations acts on the caller only', () => {
    expect(policyFor(mine.policy!, { action: 'list' })).toEqual({
      access: 'self',
      risk: 'R0',
    });
    expect(policyFor(mine.policy!, { action: 'accept' })).toEqual({
      access: 'self',
      risk: 'R1',
    });
    expect(policyFor(mine.policy!, { action: 'decline' })).toEqual({
      access: 'self',
      risk: 'R1',
    });
  });
});

describe('team_manage never hands out a link or a token', () => {
  it.each([
    ['list_members', {}],
    ['list_invites', {}],
    ['invite_link_status', {}],
    ['resend_invite', { invitationId: 'i1' }],
    ['restore_member', { memberId: 'm-mem' }],
    ['copy_invite_link', {}],
  ])('%s', async (action, extra) => {
    const { team } = setup();
    noSecrets(await gated(team)({ action, ...extra } as never, OWNER));
  });

  it('an approved invite returns the invitation without its accept link', async () => {
    const { team, deps } = setup();
    const out = await gated(team)(
      { action: 'invite', email: 'new@x.test', role: 'MEMBER' },
      { ...OWNER, approved: true },
    );
    expect(deps.members.inviteMember).toHaveBeenCalledTimes(1);
    noSecrets(out);
    expect(out).toMatchObject({
      invited: true,
      invitation: { invitationId: 'i2' },
    });
  });

  it('invite_link_status says on/off and nothing else of the link', async () => {
    const { team } = setup();
    const out = (await gated(team)(
      { action: 'invite_link_status' },
      OWNER,
    )) as Record<string, unknown>;
    expect(out.enabled).toBe(true);
    expect(out).not.toHaveProperty('url');
  });

  it('my_invitations accepts with the token but never returns it', async () => {
    const { mine, deps } = setup();
    const list = await gated(mine)({ action: 'list' }, OWNER);
    noSecrets(list);
    const out = await gated(mine)(
      { action: 'accept', invitationId: 'inv-1' },
      OWNER,
    );
    expect(deps.members.acceptInvitation).toHaveBeenCalledWith(SECRET, 'u1');
    noSecrets(out);
  });

  it('my_invitations refuses an id that is not one of the caller’s invitations', async () => {
    const { mine, deps } = setup();
    const out = await gated(mine)(
      { action: 'accept', invitationId: 'someone-else' },
      OWNER,
    );
    expect(out).toMatchObject({ ok: false });
    expect(deps.members.acceptInvitation).not.toHaveBeenCalled();
  });
});

describe('team_manage changes wait for the server’s approval', () => {
  it.each([
    ['invite', { email: 'new@x.test', role: 'MEMBER' }, 'inviteMember'],
    ['change_role', { memberId: 'm-mem', role: 'GUEST' }, 'updateMemberRole'],
    ['remove_member', { memberId: 'm-mem' }, 'removeMember'],
  ] as const)(
    '%s shows a card even with confirmation off, and does nothing until approved',
    async (action, extra, method) => {
      const { team, deps } = setup();
      const t = gated(team);
      const card = (await t(
        { action, ...extra } as never,
        OWNER,
      )) as ConfirmCard;
      expect(isConfirmCard(card)).toBe(true);
      expect(card.alwaysConfirm).toBe(true);
      expect(card.approval).toBe('web-only');
      expect(deps.members[method]).not.toHaveBeenCalled();

      // A model passing confirmed:true does not release it.
      await t({ action, ...extra, confirmed: true } as never, OWNER);
      expect(deps.members[method]).not.toHaveBeenCalled();

      await t({ action, ...extra } as never, { ...OWNER, approved: true });
      expect(deps.members[method]).toHaveBeenCalledTimes(1);
    },
  );

  it('the card names the member and both roles, from the member list', async () => {
    const { team } = setup();
    const card = (await gated(team)(
      { action: 'change_role', memberId: 'm-mem', role: 'GUEST' },
      OWNER,
    )) as ConfirmCard;
    expect(card.questions[0].question).toContain('Max');
    expect(card.questions[0].question).toContain('Member');
    expect(card.questions[0].question).toContain('Viewer');
  });

  it('an approved role change sends the chosen role for that member row', async () => {
    const { team, deps } = setup();
    await gated(team)(
      { action: 'change_role', memberId: 'm-mem', role: 'GUEST' },
      { ...OWNER, approved: true },
    );
    expect(deps.members.updateMemberRole).toHaveBeenCalledWith(
      'ws-1',
      'm-mem',
      { role: 'GUEST' },
      'u1',
    );
  });

  it('refuses to remove the caller themselves (leaving is the user’s own button)', async () => {
    const { team, deps } = setup();
    await expect(
      gated(team)({ action: 'remove_member', memberId: 'm-self' }, OWNER),
    ).rejects.toThrow(/Settings/);
    const out = await gated(team)(
      { action: 'remove_member', memberId: 'm-self' },
      { ...OWNER, approved: true },
    );
    expect(out).toMatchObject({
      handoff: true,
      destination: 'settings-leave-workspace',
    });
    expect(deps.members.removeMember).not.toHaveBeenCalled();
  });

  it('a role without team:manage is refused before any card', async () => {
    const { team, deps } = setup();
    await expect(
      gated(team, ['team:view'])(
        { action: 'invite', email: 'n@x.test' },
        OWNER,
      ),
    ).rejects.toThrow(/role/i);
    expect(deps.members.inviteMember).not.toHaveBeenCalled();
  });
});

describe('role hierarchy (only the owner manages admins)', () => {
  it('the rule: admins are the owner’s, everything else is open to team:manage', () => {
    expect(() => assertMayManageRole(ADMIN, null, 'ADMIN')).toThrow(/owner/);
    expect(() => assertMayManageRole(ADMIN, 'ADMIN', 'MEMBER')).toThrow(
      /owner/,
    );
    expect(() => assertMayManageRole(ADMIN, 'ADMIN', undefined)).toThrow(
      /owner/,
    );
    expect(() => assertMayManageRole(ADMIN, 'MEMBER', 'GUEST')).not.toThrow();
    expect(() => assertMayManageRole(OWNER, 'ADMIN', 'MEMBER')).not.toThrow();
    expect(() =>
      assertMayManageRole({ ...ADMIN, role: 'SUPER_ADMIN' }, 'ADMIN', 'GUEST'),
    ).not.toThrow();
    // No role in ctx is not the owner.
    expect(() =>
      assertMayManageRole({ userId: 'u1', workspaceId: 'ws-1' }, null, 'ADMIN'),
    ).toThrow();
  });

  it.each([
    ['invite', { email: 'n@x.test', role: 'ADMIN' }, 'inviteMember'],
    ['change_role', { memberId: 'm-mem', role: 'ADMIN' }, 'updateMemberRole'],
    [
      'change_role',
      { memberId: 'm-admin', role: 'MEMBER' },
      'updateMemberRole',
    ],
    ['remove_member', { memberId: 'm-admin' }, 'removeMember'],
  ] as const)(
    'an admin cannot %s %j: no card, and not even when approved',
    async (action, extra, method) => {
      const { team, deps } = setup();
      const t = gated(team);
      await expect(t({ action, ...extra } as never, ADMIN)).rejects.toThrow(
        /owner/,
      );
      // The approved path skips the card; the handler holds the rule too.
      await expect(
        t({ action, ...extra } as never, { ...ADMIN, approved: true }),
      ).rejects.toThrow(/owner/);
      expect(deps.members[method]).not.toHaveBeenCalled();
    },
  );

  it('the owner may invite an admin', async () => {
    const { team, deps } = setup();
    await gated(team)(
      { action: 'invite', email: 'n@x.test', role: 'ADMIN' },
      { ...OWNER, approved: true },
    );
    expect(deps.members.inviteMember).toHaveBeenCalledWith(
      'ws-1',
      { email: 'n@x.test', role: 'ADMIN' },
      'u1',
    );
  });

  it('there is no Owner role to grant', async () => {
    const { team } = setup();
    const role = team.inputSchema.role as { unwrap(): { options: string[] } };
    expect(role.unwrap().options).not.toContain('OWNER');
  });
});
