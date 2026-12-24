import { z } from 'zod';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ToolPolicy } from './tool-policy';
import type { WorkspaceMembersService } from '../../workspace-members/workspace-members.service';
import type { InviteLinkService } from '../../workspace-members/invite-link.service';
import { InviteMemberDto } from '../../workspace-members/dto/invite-member.dto';
import {
  handoff,
  isOwnerCtx,
  str,
  validationErrors,
} from './settings-tool-helpers';

/**
 * The workspace team (`team_manage`) and the caller's own invitations
 * (`my_invitations`).
 *
 * Mirrors the workspace-members routes, capability for capability:
 *  - members list: `team:view`;
 *  - invitations list, invite link status, invite, resend, cancel, role
 *    change, restore: `team:manage` (the REST guard on each);
 *  - remove: the REST route has no guard (a member removes their OWN row to
 *    leave); Maestro holds removing SOMEONE ELSE to `team:manage` and never
 *    leaves for the user (R3: Leave is a button in Settings).
 *
 * Invite, role change and remove change who can see the workspace: R2,
 * always confirmed, approved in the web app only (owner decision 2026-12-24).
 * Resend, cancel and restore are R1 (each is undone by the other).
 *
 * Role hierarchy, as the service enforces it (`assertMayManageRole`): only
 * the owner (or platform support) invites an Admin, makes someone Admin, or
 * changes or removes an Admin. Nobody is made Owner here — there is no such
 * role to grant (ownership transfer has no endpoint at all). Checked BEFORE
 * the card from `ctx.role`, so no card offers what will be refused, and again
 * by the service when it runs.
 *
 * Secrets: an invitation's token IS its accept link, and the join link's
 * code is the link. Neither ever reaches the model — every result is built
 * from an allowlist of fields, and the join link is reported as on/off only.
 */

export interface TeamManageDeps {
  members: Pick<
    WorkspaceMembersService,
    | 'getMembers'
    | 'getPendingInvitations'
    | 'inviteMember'
    | 'updateMemberRole'
    | 'removeMember'
    | 'resendInvitation'
    | 'cancelInvitation'
    | 'restoreMember'
    | 'getMyInvitations'
    | 'acceptInvitation'
    | 'rejectInvitation'
  >;
  inviteLinks: Pick<InviteLinkService, 'get'>;
}

const GRANTABLE_ROLES = ['ADMIN', 'MEMBER', 'GUEST'] as const;
type GrantableRole = (typeof GRANTABLE_ROLES)[number];

const ROLE_LABEL: Record<string, string> = {
  OWNER: 'Owner',
  ADMIN: 'Admin',
  MEMBER: 'Member',
  GUEST: 'Viewer',
};

export const TEAM_ACTIONS = [
  'list_members',
  'list_invites',
  'invite_link_status',
  'invite',
  'change_role',
  'remove_member',
  'resend_invite',
  'revoke_invite',
  'restore_member',
  'copy_invite_link',
] as const;
type TeamAction = (typeof TEAM_ACTIONS)[number];

interface MemberRow {
  id: string;
  role: string;
  userId: string | null;
  email: string;
  user?: { id: string; name: string | null; email: string } | null;
}

function memberName(m: MemberRow): string {
  return m.user?.name?.trim() || m.user?.email || m.email;
}

/** The ACCEPTED membership row behind a memberId, or a refusal. */
async function findMember(
  deps: TeamManageDeps,
  ctx: ToolContext,
  memberId: string,
): Promise<MemberRow> {
  const { members } = await deps.members.getMembers(
    ctx.workspaceId,
    ctx.userId,
  );
  const m = (members as MemberRow[]).find((row) => row.id === memberId);
  if (!m) {
    throw new Error(
      'No member with that memberId in this workspace. Call team_manage list_members first.',
    );
  }
  return m;
}

/**
 * The service's hierarchy rule, applied before a card. Exported for the spec.
 * Throws the same refusal the service would.
 */
export function assertMayManageRole(
  ctx: ToolContext,
  targetRole: string | null,
  newRole?: string,
): void {
  if (isOwnerCtx(ctx)) return;
  if (targetRole === 'ADMIN' || newRole === 'ADMIN') {
    throw new Error(
      'Only the workspace owner can manage admins. Ask the owner to do this.',
    );
  }
}

function asRole(value: unknown): GrantableRole | null {
  const r = str(value).toUpperCase();
  if (r === 'VIEWER') return 'GUEST';
  return (GRANTABLE_ROLES as readonly string[]).includes(r)
    ? (r as GrantableRole)
    : null;
}

/** Policy per action, built over the deps so a card can name the member. */
export function teamPolicy(
  deps: TeamManageDeps,
): (args: Record<string, unknown>) => ToolPolicy {
  const always = {
    access: 'team:manage',
    risk: 'R2',
    alwaysConfirm: true,
    bridge: 'web-only',
  } as const;
  return (args) => {
    switch (args.action as TeamAction) {
      case 'list_members':
        return { access: 'team:view', risk: 'R0' };
      case 'list_invites':
      case 'invite_link_status':
        return { access: 'team:manage', risk: 'R0' };
      case 'copy_invite_link':
        return { access: 'read', risk: 'R0' };
      case 'invite':
        return {
          ...always,
          confirm: (a, ctx) => {
            const role = asRole(a.role) ?? 'MEMBER';
            assertMayManageRole(ctx, null, role);
            const email = str(a.email);
            if (!email) throw new Error('Give the email address to invite.');
            return {
              summary: `Invite ${email} to this workspace as ${ROLE_LABEL[role]}. They get an email with a link to join.`,
              yesLabel: 'Yes, send the invite',
            };
          },
        };
      case 'change_role':
        return {
          ...always,
          confirmAsync: async (a, ctx) => {
            const role = asRole(a.role);
            if (!role) throw new Error('role must be ADMIN, MEMBER or GUEST.');
            const m = await findMember(deps, ctx, str(a.memberId));
            assertMayManageRole(ctx, m.role, role);
            return {
              summary: `Change ${memberName(m)}'s role from ${ROLE_LABEL[m.role] ?? m.role} to ${ROLE_LABEL[role]}.`,
              yesLabel: 'Yes, change the role',
            };
          },
        };
      case 'remove_member':
        return {
          ...always,
          confirmAsync: async (a, ctx) => {
            const m = await findMember(deps, ctx, str(a.memberId));
            if (m.userId === ctx.userId) {
              throw new Error(
                'That is the user themselves. Leaving a workspace is done in Settings (navigate_to settings-leave-workspace).',
              );
            }
            assertMayManageRole(ctx, m.role, undefined);
            return {
              summary: `Remove ${memberName(m)} (${ROLE_LABEL[m.role] ?? m.role}) from this workspace. They lose access at once; it can be undone for 15 minutes.`,
              yesLabel: 'Yes, remove them',
            };
          },
        };
      case 'resend_invite':
      case 'revoke_invite':
      case 'restore_member':
        return { access: 'team:manage', risk: 'R1' };
      default:
        return { access: 'team:manage', risk: 'R2' };
    }
  };
}

function inviteView(row: Record<string, unknown>) {
  return {
    invitationId: row.id,
    email: row.email,
    role: ROLE_LABEL[String(row.role)] ?? row.role,
    status: row.status,
    expiresAt: row.expiresAt,
    invitedBy: row.invitedByName ?? null,
  };
}

export function createTeamManageTools(
  deps: TeamManageDeps,
): AgentToolDefinition[] {
  async function listMembers(ctx: ToolContext) {
    const res = await deps.members.getMembers(ctx.workspaceId, ctx.userId);
    const owner = res.owner as
      | {
          id: string;
          name: string | null;
          email: string;
          lastActiveAt: string | null;
        }
      | null
      | undefined;
    return {
      owner: owner
        ? {
            userId: owner.id,
            name: owner.name ?? owner.email,
            email: owner.email,
            role: 'Owner',
            lastActiveAt: owner.lastActiveAt,
          }
        : null,
      members: (
        res.members as Array<MemberRow & { lastActiveAt: string | null }>
      ).map((m) => ({
        memberId: m.id,
        userId: m.userId,
        name: memberName(m),
        email: m.user?.email ?? m.email,
        role: ROLE_LABEL[m.role] ?? m.role,
        lastActiveAt: m.lastActiveAt,
      })),
      total: res.totalMembers,
    };
  }

  async function invite(args: Record<string, unknown>, ctx: ToolContext) {
    const role = asRole(args.role) ?? 'MEMBER';
    assertMayManageRole(ctx, null, role);
    const dto = { email: str(args.email), role } as InviteMemberDto;
    const problems = await validationErrors(InviteMemberDto, dto);
    if (problems.length)
      return { invited: false, message: problems.join('; ') };
    const res = await deps.members.inviteMember(
      ctx.workspaceId,
      dto,
      ctx.userId,
    );
    const inv = res.invitation as Record<string, unknown>;
    return {
      invited: true,
      invitation: {
        invitationId: inv.id,
        email: inv.email,
        role: ROLE_LABEL[String(inv.role)] ?? inv.role,
        expiresAt: inv.expiresAt,
      },
    };
  }

  async function changeRole(args: Record<string, unknown>, ctx: ToolContext) {
    const role = asRole(args.role);
    if (!role)
      return {
        changed: false,
        message: 'role must be ADMIN, MEMBER or GUEST.',
      };
    // Re-checked after approval: the member's role may have moved meanwhile.
    const m = await findMember(deps, ctx, str(args.memberId));
    assertMayManageRole(ctx, m.role, role);
    await deps.members.updateMemberRole(
      ctx.workspaceId,
      m.id,
      { role } as never,
      ctx.userId,
    );
    return {
      changed: true,
      memberId: m.id,
      name: memberName(m),
      role: ROLE_LABEL[role],
    };
  }

  async function removeMember(args: Record<string, unknown>, ctx: ToolContext) {
    const m = await findMember(deps, ctx, str(args.memberId));
    if (m.userId === ctx.userId) {
      return handoff(
        'settings-leave-workspace',
        'Leaving the workspace is done by the user.',
      );
    }
    assertMayManageRole(ctx, m.role, undefined);
    await deps.members.removeMember(ctx.workspaceId, m.id, ctx.userId);
    return {
      removed: true,
      memberId: m.id,
      name: memberName(m),
      undo: 'team_manage restore_member with this memberId undoes it within 15 minutes.',
    };
  }

  return [
    {
      name: 'team_manage',
      description:
        "Read or change this workspace's team.\n\n" +
        'Actions:\n' +
        '- list_members: everyone in the workspace, with memberId and role (Owner, Admin, Member, Viewer).\n' +
        '- list_invites: pending and lapsed invitations, with invitationId.\n' +
        '- invite_link_status: whether the shareable join link is on. The link itself is never shown here — the user copies it in Settings → Members.\n' +
        '- invite (email, role ADMIN|MEMBER|GUEST — GUEST is "Viewer"), change_role (memberId, role), remove_member (memberId): each shows a card the user approves in the web app.\n' +
        '- resend_invite, revoke_invite (invitationId); restore_member (memberId, within 15 minutes of a removal).\n' +
        'Only the owner can invite, promote, change or remove an Admin. Nobody can be made Owner here. ' +
        'Never put an invite or join link in chat.',
      inputSchema: {
        action: z.enum(TEAM_ACTIONS),
        email: z.string().optional(),
        role: z.enum(['ADMIN', 'MEMBER', 'GUEST', 'VIEWER']).optional(),
        memberId: z.string().optional(),
        invitationId: z.string().optional(),
      },
      policy: teamPolicy(deps),
      handler: async (args, ctx) => {
        switch (args.action as TeamAction) {
          case 'list_members':
            return listMembers(ctx);
          case 'list_invites': {
            const rows = await deps.members.getPendingInvitations(
              ctx.workspaceId,
              ctx.userId,
            );
            return {
              invitations: (rows as unknown as Record<string, unknown>[]).map(
                inviteView,
              ),
            };
          }
          case 'invite_link_status': {
            const link = await deps.inviteLinks.get(ctx.workspaceId);
            // Status only: the URL carries the join code.
            return {
              enabled: link.enabled,
              where: 'Settings → Members → Invite link (copy it there).',
            };
          }
          case 'copy_invite_link':
            return handoff(
              'settings-team',
              'Invite and join links are never shown in chat; the user copies them in Settings → Members.',
            );
          case 'invite':
            return invite(args, ctx);
          case 'change_role':
            return changeRole(args, ctx);
          case 'remove_member':
            return removeMember(args, ctx);
          case 'resend_invite': {
            const row = await deps.members.resendInvitation(
              ctx.workspaceId,
              str(args.invitationId),
              ctx.userId,
            );
            return {
              resent: true,
              invitation: inviteView(row as unknown as Record<string, unknown>),
            };
          }
          case 'revoke_invite':
            await deps.members.cancelInvitation(
              ctx.workspaceId,
              str(args.invitationId),
              ctx.userId,
            );
            return { revoked: true, invitationId: str(args.invitationId) };
          case 'restore_member': {
            const res = await deps.members.restoreMember(
              ctx.workspaceId,
              str(args.memberId),
              ctx.userId,
            );
            const m = res.member as Record<string, unknown>;
            return {
              restored: true,
              memberId: m.id,
              email: m.email,
              role: ROLE_LABEL[String(m.role)] ?? m.role,
            };
          }
          default:
            return {
              message: `Unknown action. Use one of: ${TEAM_ACTIONS.join(', ')}.`,
            };
        }
      },
    },
    {
      name: 'my_invitations',
      description:
        "The invitations sent to the user's OWN email to join other workspaces. " +
        'Actions: list; accept or decline (invitationId from the list). After accepting, offer switch_workspace.',
      inputSchema: {
        action: z.enum(['list', 'accept', 'decline']),
        invitationId: z.string().optional(),
      },
      policy: (args) =>
        args.action === 'list'
          ? { access: 'self', risk: 'R0' }
          : { access: 'self', risk: 'R1' },
      handler: async (args, ctx) => {
        const rows = (await deps.members.getMyInvitations(
          ctx.userId,
        )) as unknown as Array<{
          id: string;
          token: string;
          role: string;
          expiresAt: Date;
          workspace?: { id: string; name: string } | null;
          inviter?: { name: string | null } | null;
        }>;
        if (args.action === 'list') {
          return {
            invitations: rows.map((r) => ({
              invitationId: r.id,
              workspace: r.workspace?.name ?? null,
              role: ROLE_LABEL[r.role] ?? r.role,
              invitedBy: r.inviter?.name ?? null,
              expiresAt: r.expiresAt,
            })),
          };
        }
        const row = rows.find((r) => r.id === str(args.invitationId));
        if (!row) {
          return {
            ok: false,
            message:
              'No pending invitation with that id. Call my_invitations list first.',
          };
        }
        // The token is the accept link's secret: used here, never returned.
        if (args.action === 'accept') {
          await deps.members.acceptInvitation(row.token, ctx.userId);
          return {
            accepted: true,
            workspace: row.workspace
              ? { id: row.workspace.id, name: row.workspace.name }
              : null,
            next: 'Offer switch_workspace to open it.',
          };
        }
        if (args.action === 'decline') {
          await deps.members.rejectInvitation(row.token, ctx.userId);
          return { declined: true, workspace: row.workspace?.name ?? null };
        }
        return { message: 'Unknown action. Use list, accept or decline.' };
      },
    },
  ];
}
