import { z } from 'zod';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ToolPolicy } from './tool-policy';
import type { WorkspaceService } from '../../workspace/workspace.service';
import type { MyWorkspacesService } from '../../users/my-workspaces.service';
import { UpdateWorkspaceDto } from '../../workspace/dto/update-workspace.dto';
import { CreateWorkspaceDto } from '../../workspace/dto/create-workspace.dto';
import {
  APPROVAL_POLICIES,
  type ApprovalPolicy,
} from '../../drizzle/schema/workspace.schema';
import { isIanaTimeZone } from '../../common/validators/is-iana-time-zone';
import { handoff, str, validationErrors } from './settings-tool-helpers';

/**
 * The workspace itself: its General settings and publishing defaults, its
 * approval policy, creating another workspace, and moving the chat to a
 * different one.
 *
 * Mirrors `PATCH /workspace/:workspaceId` (`workspace:manage`) and
 * `POST /workspace` (any signed-in user). Two parts of the same PATCH are
 * held tighter:
 *  - a time-zone change that also MOVES the existing channels and scheduled
 *    posts (`applyTimezoneToChannels`) reschedules the team's queue: R2,
 *    always confirmed;
 *  - the approval policy is the owner's alone (`approvals:manage`), and a
 *    switch to `none` clears every pending approval request: R2, always
 *    confirmed. The service re-checks the role under its lock.
 *
 * Never offered (R3, link only): deleting the workspace, transferring
 * ownership. The logo is not offered either: it is an uploaded file the
 * General page presigns, nothing that can be typed in chat.
 */

export interface WorkspaceManageDeps {
  workspaces: Pick<WorkspaceService, 'findDetail' | 'update' | 'create'>;
  myWorkspaces: Pick<MyWorkspacesService, 'list'>;
}

export const WORKSPACE_ACTIONS = [
  'get',
  'update',
  'set_approval_policy',
  'create',
  'delete',
  'transfer_ownership',
] as const;
type WorkspaceAction = (typeof WORKSPACE_ACTIONS)[number];

const POLICY_LABEL: Record<ApprovalPolicy, string> = {
  none: 'off (nobody needs approval)',
  members: 'members need approval',
  everyone: 'everyone needs approval',
};

/** Policy per action, built over the deps so a card can read the workspace. */
export function workspaceManagePolicy(
  deps: WorkspaceManageDeps,
): (args: Record<string, unknown>) => ToolPolicy {
  return (args) => {
    switch (args.action as WorkspaceAction) {
      case 'get':
        return { access: 'settings:view', risk: 'R0' };
      case 'update':
        if (args.moveExisting === true) {
          return {
            access: 'workspace:manage',
            risk: 'R2',
            alwaysConfirm: true,
            bridge: 'web-only',
            confirmAsync: async (a, ctx) => {
              const ws = await deps.workspaces.findDetail(ctx.workspaceId);
              const to = str(a.timezone) || ws.timezone;
              return {
                summary:
                  `Change ${ws.name}'s time zone from ${ws.timezone} to ${to} and move every channel and scheduled post to it. ` +
                  'Each post keeps the local time it had, so its actual send time changes.' +
                  describeOtherChanges(a),
                yesLabel: 'Yes, move the schedule',
              };
            },
          };
        }
        return { access: 'workspace:manage', risk: 'R1' };
      case 'set_approval_policy':
        return {
          access: 'approvals:manage',
          risk: 'R2',
          alwaysConfirm: true,
          bridge: 'web-only',
          confirmAsync: async (a, ctx) => {
            const ws = await deps.workspaces.findDetail(ctx.workspaceId);
            const to = a.approvalPolicy as ApprovalPolicy;
            const from = ws.approvalPolicy as ApprovalPolicy | null;
            const clears =
              to === 'none' || from === 'none'
                ? ' Every pending approval request is cleared.'
                : '';
            return {
              summary: `Change approvals in ${ws.name} from "${POLICY_LABEL[from ?? 'none']}" to "${POLICY_LABEL[to] ?? to}".${clears}`,
              yesLabel: 'Yes, change approvals',
            };
          },
        };
      case 'create':
        // POST /workspace: any signed-in user, limited by their plan.
        return { access: 'self', risk: 'R1' };
      case 'delete':
      case 'transfer_ownership':
        // R3: answered with a link, nothing runs.
        return { access: 'read', risk: 'R0' };
      default:
        return { access: 'workspace:manage', risk: 'R2' };
    }
  };
}

function describeOtherChanges(a: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof a.name === 'string') parts.push(`rename it to "${a.name}"`);
  if (typeof a.description === 'string') parts.push('update the description');
  if (typeof a.shortenLinksDefault === 'boolean') {
    parts.push(
      `shorten links by default: ${a.shortenLinksDefault ? 'on' : 'off'}`,
    );
  }
  if (typeof a.utmDefault === 'boolean') {
    parts.push(`UTM tags by default: ${a.utmDefault ? 'on' : 'off'}`);
  }
  return parts.length ? ` Also: ${parts.join('; ')}.` : '';
}

function detailView(ws: Awaited<ReturnType<WorkspaceService['findDetail']>>) {
  return {
    id: ws.id,
    name: ws.name,
    description: ws.description,
    timezone: ws.timezone,
    approvalPolicy: ws.approvalPolicy,
    shortenLinksDefault: ws.shortenLinksDefault,
    utmDefault: ws.utmDefault,
    hasLogo: Boolean(ws.logo),
    ownerName: ws.ownerName,
    createdAt: ws.createdAt,
  };
}

/** The PATCH body for `update` — only the fields this tool offers. */
export function updateBody(a: Record<string, unknown>): UpdateWorkspaceDto {
  const dto: UpdateWorkspaceDto = {};
  if (typeof a.name === 'string') dto.name = a.name.trim();
  if (typeof a.description === 'string') dto.description = a.description;
  if (typeof a.timezone === 'string') dto.timezone = a.timezone.trim();
  if (typeof a.shortenLinksDefault === 'boolean') {
    dto.shortenLinksDefault = a.shortenLinksDefault;
  }
  if (typeof a.utmDefault === 'boolean') dto.utmDefault = a.utmDefault;
  if (a.moveExisting === true) dto.applyTimezoneToChannels = true;
  return dto;
}

export function createWorkspaceManageTools(
  deps: WorkspaceManageDeps,
): AgentToolDefinition[] {
  async function update(args: Record<string, unknown>, ctx: ToolContext) {
    const dto = updateBody(args);
    if (Object.keys(dto).length === 0) {
      return { updated: false, message: 'Nothing to change was given.' };
    }
    if (dto.applyTimezoneToChannels && dto.timezone === undefined) {
      return {
        updated: false,
        message:
          'Moving the schedule needs the new time zone. Ask the user which zone.',
      };
    }
    if (dto.timezone !== undefined && !isIanaTimeZone(dto.timezone)) {
      return {
        updated: false,
        message: `"${dto.timezone}" is not a time zone. Use an IANA name such as "Europe/London".`,
      };
    }
    const problems = await validationErrors(UpdateWorkspaceDto, dto);
    if (problems.length)
      return { updated: false, message: problems.join('; ') };
    const { timezoneMove } = await deps.workspaces.update(
      ctx.workspaceId,
      dto,
      ctx.userId,
      ctx.role,
    );
    const saved = await deps.workspaces.findDetail(ctx.workspaceId);
    return {
      updated: true,
      workspace: detailView(saved),
      ...(timezoneMove
        ? {
            moved: {
              channels: timezoneMove.movedChannels,
              posts: timezoneMove.rescheduledPosts,
              notMoved: timezoneMove.unmovedPosts,
              stillRunning: timezoneMove.queued,
            },
          }
        : {}),
    };
  }

  async function setApprovalPolicy(
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) {
    const policy = args.approvalPolicy;
    if (!(APPROVAL_POLICIES as readonly unknown[]).includes(policy)) {
      return {
        updated: false,
        message: `approvalPolicy must be one of: ${APPROVAL_POLICIES.join(', ')}.`,
      };
    }
    const { clearedApprovals } = await deps.workspaces.update(
      ctx.workspaceId,
      { approvalPolicy: policy as ApprovalPolicy },
      ctx.userId,
      ctx.role,
    );
    return { updated: true, approvalPolicy: policy, clearedApprovals };
  }

  async function create(args: Record<string, unknown>, ctx: ToolContext) {
    const dto: CreateWorkspaceDto = { name: str(args.name) };
    if (typeof args.description === 'string') {
      dto.description = args.description;
    }
    const timezone = str(args.timezone);
    if (timezone) {
      if (!isIanaTimeZone(timezone)) {
        return {
          created: false,
          message: `"${timezone}" is not a time zone. Use an IANA name such as "Europe/London".`,
        };
      }
      dto.timezone = timezone;
    }
    const problems = await validationErrors(CreateWorkspaceDto, dto);
    if (problems.length)
      return { created: false, message: problems.join('; ') };
    const ws = await deps.workspaces.create(dto, ctx.userId);
    return {
      created: true,
      workspace: { id: ws.id, name: ws.name, timezone: ws.timezone },
      next: 'This chat stays in the current workspace. Offer switch_workspace to move to the new one.',
    };
  }

  const policy = workspaceManagePolicy(deps);

  return [
    {
      name: 'workspace_manage',
      description:
        "Read or change THIS workspace's settings, or create a new workspace.\n\n" +
        'Actions:\n' +
        '- get: name, description, time zone, approval policy, publishing defaults (shorten links, UTM tags).\n' +
        '- update: change name, description, timezone, shortenLinksDefault, utmDefault. Send only what changes. ' +
        'A new time zone alone changes only the zone; set moveExisting:true to ALSO move every channel and ' +
        'scheduled post to it — that reschedules the queue and needs the user to approve a card.\n' +
        '- set_approval_policy: none | members | everyone. Owner only; always shows a card. ' +
        '"none" clears every pending approval request.\n' +
        '- create: a new workspace (name, optional description and timezone). Then offer switch_workspace.\n' +
        '- delete, transfer_ownership: Maestro never does these — they return where to send the user.',
      inputSchema: {
        action: z.enum(WORKSPACE_ACTIONS),
        name: z.string().max(40).optional(),
        description: z.string().max(500).optional(),
        timezone: z
          .string()
          .optional()
          .describe('An IANA zone such as "America/New_York".'),
        moveExisting: z
          .boolean()
          .optional()
          .describe(
            'update: also move channels and scheduled posts to the new zone.',
          ),
        shortenLinksDefault: z.boolean().optional(),
        utmDefault: z.boolean().optional(),
        approvalPolicy: z.enum(APPROVAL_POLICIES).optional(),
      },
      policy,
      handler: async (args, ctx) => {
        switch (args.action as WorkspaceAction) {
          case 'get':
            return {
              workspace: detailView(
                await deps.workspaces.findDetail(ctx.workspaceId),
              ),
            };
          case 'update':
            return update(args, ctx);
          case 'set_approval_policy':
            return setApprovalPolicy(args, ctx);
          case 'create':
            return create(args, ctx);
          case 'delete':
            return handoff(
              'workspace-delete',
              'Deleting a workspace is permanent and the owner confirms it by typing its name.',
            );
          case 'transfer_ownership':
            return handoff(
              'workspaces',
              'Ownership cannot be transferred from chat.',
            );
          default:
            return {
              message: `Unknown action. Use one of: ${WORKSPACE_ACTIONS.join(', ')}.`,
            };
        }
      },
    },
    {
      name: 'switch_workspace',
      description:
        'List the workspaces the user belongs to, or move them to another one. ' +
        'Without workspaceId it lists them (name, their role there). With a workspaceId from that list ' +
        'it returns a switch the app performs: a NEW conversation opens in that workspace (a chat belongs to one workspace). ' +
        'Only use a workspaceId the list returned.',
      inputSchema: {
        workspaceId: z
          .string()
          .optional()
          .describe('The workspace to move to, from the list.'),
      },
      policy: { access: 'self', risk: 'R0' },
      handler: async (args, ctx) => {
        const { workspaces } = await deps.myWorkspaces.list(ctx.userId);
        const target = str(args.workspaceId);
        if (!target) {
          return {
            current: ctx.workspaceId,
            workspaces: workspaces.map((w) => ({
              id: w.id,
              name: w.name,
              role: w.role,
              current: w.id === ctx.workspaceId,
            })),
          };
        }
        const ws = workspaces.find((w) => w.id === target);
        if (!ws) {
          return {
            ok: false,
            message:
              'That is not one of the user’s workspaces. Call switch_workspace without an id to list them.',
          };
        }
        if (ws.id === ctx.workspaceId) {
          return { ok: true, message: `Already in ${ws.name}.` };
        }
        return {
          kind: 'client_action' as const,
          action: 'switch_workspace' as const,
          workspaceId: ws.id,
          name: ws.name,
          role: ws.role,
        };
      },
    },
  ];
}
