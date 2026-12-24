import { NotFoundException } from '@nestjs/common';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { gateTools } from './capability-gate';
import { isConfirmCard, type ConfirmCard } from './confirm';
import { policyFor } from './tool-policy';
import {
  createWorkspaceManageTools,
  updateBody,
  type WorkspaceManageDeps,
} from './workspace-manage.tools';

const CTX: ToolContext = { userId: 'u1', workspaceId: 'ws-1', role: 'OWNER' };
const APPROVED: ToolContext = { ...CTX, approved: true };

function setup() {
  const detail = {
    id: 'ws-1',
    name: 'Acme',
    description: null,
    timezone: 'UTC',
    approvalPolicy: 'members',
    shortenLinksDefault: false,
    utmDefault: false,
    logo: null,
    ownerName: 'Olive',
    createdAt: new Date('2026-01-01'),
  };
  const deps = {
    workspaces: {
      findDetail: jest.fn().mockResolvedValue(detail),
      update: jest
        .fn()
        .mockResolvedValue({
          workspace: detail,
          timezoneMove: null,
          clearedApprovals: 0,
        }),
      create: jest
        .fn()
        .mockResolvedValue({ id: 'ws-new', name: 'New', timezone: 'UTC' }),
    },
    myWorkspaces: {
      list: jest.fn().mockResolvedValue({
        workspaces: [
          { id: 'ws-1', name: 'Acme', role: 'OWNER' },
          { id: 'ws-2', name: 'Client', role: 'MEMBER' },
        ],
      }),
    },
  };
  const [manage, switcher] = createWorkspaceManageTools(
    deps as unknown as WorkspaceManageDeps,
  );
  return { deps, manage, switcher };
}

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

describe('workspace_manage policy', () => {
  const { manage, switcher } = setup();
  const p = (args: Record<string, unknown>) => policyFor(manage.policy!, args);

  it('reads with settings:view; a plain save is R1 workspace:manage', () => {
    expect(p({ action: 'get' })).toEqual({
      access: 'settings:view',
      risk: 'R0',
    });
    expect(p({ action: 'update', timezone: 'Asia/Karachi' })).toEqual({
      access: 'workspace:manage',
      risk: 'R1',
    });
  });

  it('moving the schedule to a new zone is R2, always confirmed, web only', () => {
    expect(
      p({ action: 'update', timezone: 'Asia/Karachi', moveExisting: true }),
    ).toMatchObject({
      access: 'workspace:manage',
      risk: 'R2',
      alwaysConfirm: true,
      bridge: 'web-only',
    });
  });

  it('the approval policy is the owner’s (approvals:manage), R2, always confirmed', () => {
    expect(
      p({ action: 'set_approval_policy', approvalPolicy: 'none' }),
    ).toMatchObject({
      access: 'approvals:manage',
      risk: 'R2',
      alwaysConfirm: true,
      bridge: 'web-only',
    });
  });

  it('create acts for the caller (POST /workspace has no workspace guard)', () => {
    expect(p({ action: 'create' })).toEqual({ access: 'self', risk: 'R1' });
  });

  it('delete and transfer_ownership write nothing', () => {
    expect(p({ action: 'delete' })).toEqual({ access: 'read', risk: 'R0' });
    expect(p({ action: 'transfer_ownership' })).toEqual({
      access: 'read',
      risk: 'R0',
    });
  });

  it('switch_workspace is a read of the caller’s own workspaces', () => {
    expect(policyFor(switcher.policy!, {})).toEqual({
      access: 'self',
      risk: 'R0',
    });
  });
});

describe('workspace_manage update', () => {
  it('never sends the approval policy or a channel move it was not asked for', () => {
    const body = updateBody({
      name: 'X',
      timezone: 'Asia/Karachi',
      approvalPolicy: 'none',
    });
    expect(body).toEqual({ name: 'X', timezone: 'Asia/Karachi' });
    expect(body).not.toHaveProperty('applyTimezoneToChannels');
    expect(body).not.toHaveProperty('approvalPolicy');
  });

  it('moving the schedule waits for approval, and the card names both zones', async () => {
    const { manage, deps } = setup();
    const t = gated(manage);
    const args = {
      action: 'update',
      timezone: 'Asia/Karachi',
      moveExisting: true,
    };
    const card = (await t(args, CTX)) as ConfirmCard;
    expect(isConfirmCard(card)).toBe(true);
    expect(card.questions[0].question).toContain('from UTC to Asia/Karachi');
    expect(deps.workspaces.update).not.toHaveBeenCalled();

    await t(args, APPROVED);
    expect(deps.workspaces.update).toHaveBeenCalledWith(
      'ws-1',
      { timezone: 'Asia/Karachi', applyTimezoneToChannels: true },
      'u1',
      'OWNER',
    );
  });

  it('a plain zone change saves at once without moving anything', async () => {
    const { manage, deps } = setup();
    await gated(manage)({ action: 'update', timezone: 'Asia/Karachi' }, CTX);
    expect(deps.workspaces.update).toHaveBeenCalledWith(
      'ws-1',
      { timezone: 'Asia/Karachi' },
      'u1',
      'OWNER',
    );
  });

  it('refuses a zone that is not IANA, writing nothing', async () => {
    const { manage, deps } = setup();
    const out = await gated(manage)(
      { action: 'update', timezone: 'Mars/Base' },
      CTX,
    );
    expect(out).toMatchObject({ updated: false });
    expect(deps.workspaces.update).not.toHaveBeenCalled();
  });
});

describe('workspace_manage approval policy', () => {
  it('a card first; the card says a switch to none clears pending requests', async () => {
    const { manage, deps } = setup();
    const t = gated(manage);
    const card = (await t(
      { action: 'set_approval_policy', approvalPolicy: 'none' },
      CTX,
    )) as ConfirmCard;
    expect(card.questions[0].question).toMatch(
      /pending approval request is cleared/,
    );
    expect(deps.workspaces.update).not.toHaveBeenCalled();
    await t(
      { action: 'set_approval_policy', approvalPolicy: 'none' },
      APPROVED,
    );
    expect(deps.workspaces.update).toHaveBeenCalledWith(
      'ws-1',
      { approvalPolicy: 'none' },
      'u1',
      'OWNER',
    );
  });

  it('an admin (no approvals:manage) is refused before a card', async () => {
    const { manage, deps } = setup();
    const t = gated(manage, ['settings:view', 'workspace:manage']);
    await expect(
      t(
        { action: 'set_approval_policy', approvalPolicy: 'none' },
        { ...CTX, role: 'ADMIN' },
      ),
    ).rejects.toThrow(/role/i);
    expect(deps.workspaces.findDetail).not.toHaveBeenCalled();
    expect(deps.workspaces.update).not.toHaveBeenCalled();
  });
});

describe('workspace_manage R3', () => {
  it.each([
    ['delete', 'workspace-delete'],
    ['transfer_ownership', 'workspaces'],
  ])('%s only says where to go', async (action, destination) => {
    const { manage, deps } = setup();
    const out = await gated(manage)({ action }, APPROVED);
    expect(out).toMatchObject({ handoff: true, destination });
    expect(deps.workspaces.update).not.toHaveBeenCalled();
    expect(deps.workspaces.create).not.toHaveBeenCalled();
  });
});

describe('switch_workspace', () => {
  it('lists the caller’s workspaces', async () => {
    const { switcher } = setup();
    const out = (await gated(switcher)({}, CTX)) as { workspaces: unknown[] };
    expect(out.workspaces).toHaveLength(2);
  });

  it('returns a client action only for a workspace the caller belongs to', async () => {
    const { switcher } = setup();
    expect(await gated(switcher)({ workspaceId: 'ws-2' }, CTX)).toEqual({
      kind: 'client_action',
      action: 'switch_workspace',
      workspaceId: 'ws-2',
      name: 'Client',
      role: 'MEMBER',
    });
    const foreign = (await gated(switcher)(
      { workspaceId: 'ws-999' },
      CTX,
    )) as Record<string, unknown>;
    expect(foreign.kind).toBeUndefined();
    expect(foreign.ok).toBe(false);
  });
});
