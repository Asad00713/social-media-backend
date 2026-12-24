import { NotFoundException } from '@nestjs/common';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { gateTools } from './capability-gate';
import { isConfirmCard, type ConfirmCard } from './confirm';
import { policyFor } from './tool-policy';
import {
  createAccountSettingsTools,
  type AccountSettingsDeps,
} from './account-settings.tools';
import {
  createNotificationTools,
  type NotificationToolDeps,
} from './notifications.tools';
import {
  createIntegrationsTools,
  type IntegrationsDeps,
} from './integrations.tools';
import {
  createMaestroSettingsTools,
  type MaestroSettingsDeps,
} from './maestro-settings.tools';
import { createHelpTools, type HelpDeps } from './help.tools';

/**
 * The self-service phase 5 tools: account, notifications, integrations,
 * Maestro settings and help.
 */

const CTX: ToolContext = { userId: 'u1', workspaceId: 'ws-1', role: 'OWNER' };
const APPROVED: ToolContext = { ...CTX, approved: true };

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

function mocksOf(deps: object): jest.Mock[] {
  return Object.values(deps).flatMap((v) =>
    typeof v === 'function'
      ? [v as jest.Mock]
      : v && typeof v === 'object'
        ? mocksOf(v)
        : [],
  );
}

describe('account_settings', () => {
  function setup() {
    const deps = {
      users: {
        findOne: jest
          .fn()
          .mockResolvedValue({
            name: 'Me',
            email: 'me@x.test',
            avatarUrl: null,
            useCase: 'own_brand',
          }),
        update: jest
          .fn()
          .mockResolvedValue({ name: 'New', useCase: 'clients' }),
        setAvatar: jest.fn().mockResolvedValue({}),
      },
      preferences: {
        getWithExplicitKeys: jest.fn().mockResolvedValue({}),
        updateWithExplicitKeys: jest.fn().mockResolvedValue({ theme: 'dark' }),
      },
      marketing: {
        get: jest.fn().mockResolvedValue({ subscribed: true }),
        set: jest.fn().mockResolvedValue({ subscribed: false }),
      },
      r2: { isOwnPublicUrl: jest.fn().mockReturnValue(false) },
    };
    const [tool] = createAccountSettingsTools(
      deps as unknown as AccountSettingsDeps,
    );
    return { deps, tool };
  }

  it('every action acts on the caller only', () => {
    const { tool } = setup();
    expect(policyFor(tool.policy!, { action: 'get' })).toEqual({
      access: 'self',
      risk: 'R0',
    });
    expect(policyFor(tool.policy!, { action: 'update_profile' })).toEqual({
      access: 'self',
      risk: 'R1',
    });
  });

  it('a profile update never carries an email or a password, whatever the args hold', async () => {
    const { tool, deps } = setup();
    await gated(tool)(
      {
        action: 'update_profile',
        name: ' New ',
        email: 'evil@x.test',
        password: 'hunter2',
      } as never,
      CTX,
    );
    expect(deps.users.update).toHaveBeenCalledWith('u1', { name: 'New' });
  });

  it('a picture URL we did not issue is never stored', async () => {
    const { tool, deps } = setup();
    const out = await gated(tool)(
      { action: 'set_avatar', avatarUrl: 'https://tracker.test/p.gif' },
      CTX,
    );
    expect(deps.r2.isOwnPublicUrl).toHaveBeenCalledWith(
      'https://tracker.test/p.gif',
      'avatar',
    );
    expect(deps.users.setAvatar).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      handoff: true,
      destination: 'settings-profile',
    });
  });

  it('preferences are validated like the REST route', async () => {
    const { tool, deps } = setup();
    const bad = await gated(tool)(
      { action: 'update_preferences', timezone: 'Mars/Base' },
      CTX,
    );
    expect(bad).toMatchObject({ updated: false });
    expect(deps.preferences.updateWithExplicitKeys).not.toHaveBeenCalled();
    await gated(tool)({ action: 'update_preferences', theme: 'dark' }, CTX);
    expect(deps.preferences.updateWithExplicitKeys).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ theme: 'dark' }),
    );
  });

  it.each([
    ['change_email', 'settings-change-email'],
    ['change_password', 'settings-security'],
    ['two_factor', 'settings-security'],
    ['sign_out_sessions', 'settings-security'],
    ['delete_account', 'settings-delete-account'],
  ])(
    '%s (R3) only says where to go and touches no service',
    async (action, destination) => {
      const { tool, deps } = setup();
      const out = await gated(tool)(
        { action, password: 'x' } as never,
        APPROVED,
      );
      expect(out).toMatchObject({ handoff: true, destination });
      for (const m of mocksOf(deps)) expect(m).not.toHaveBeenCalled();
    },
  );
});

describe('notifications', () => {
  function setup() {
    const deps = {
      notifications: {
        findAllByUser: jest
          .fn()
          .mockResolvedValue({
            data: [],
            pagination: { total: 0 },
            unreadCount: 0,
          }),
        getUnreadCount: jest.fn().mockResolvedValue(3),
        markMultipleAsRead: jest.fn().mockResolvedValue(2),
        markAllAsRead: jest.fn().mockResolvedValue(5),
        delete: jest.fn().mockResolvedValue(true),
      },
      gateway: { sendUnreadCountUpdate: jest.fn() },
      preferences: {
        list: jest.fn().mockResolvedValue({ events: [] }),
        update: jest.fn().mockResolvedValue({ events: [] }),
      },
      pause: {
        get: jest.fn(),
        set: jest.fn().mockResolvedValue({ pausedUntil: null }),
      },
      routes: {
        list: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 'r1' }),
        update: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
      },
    };
    const [tool] = createNotificationTools(
      deps as unknown as NotificationToolDeps,
    );
    return { deps, tool };
  }

  it('policies mirror the REST routes', () => {
    const { tool } = setup();
    const p = (action: string) => policyFor(tool.policy!, { action });
    expect(p('list')).toEqual({ access: 'self', risk: 'R0', taints: true });
    expect(p('mark_all_read')).toEqual({ access: 'self', risk: 'R1' });
    expect(p('pause')).toEqual({ access: 'self', risk: 'R1' });
    expect(p('get_preferences')).toEqual({ access: 'team:view', risk: 'R0' });
    expect(p('update_preferences')).toEqual({
      access: 'team:view',
      risk: 'R1',
    });
    expect(p('toggle_alert_route')).toEqual({
      access: 'channels:manage',
      risk: 'R1',
    });
    expect(p('create_alert_route')).toMatchObject({
      access: 'channels:manage',
      risk: 'R2',
      bridge: 'web-only',
    });
  });

  it('marking read pushes the new unread count to the bell', async () => {
    const { tool, deps } = setup();
    await gated(tool)({ action: 'mark_read', ids: ['n1', 'n2'] }, CTX);
    expect(deps.notifications.markMultipleAsRead).toHaveBeenCalledWith(
      ['n1', 'n2'],
      'u1',
    );
    expect(deps.gateway.sendUnreadCountUpdate).toHaveBeenCalledWith('u1', 3);
  });

  it('a new alert route (posts outside the app) waits for approval', async () => {
    const { tool, deps } = setup();
    const args = {
      action: 'create_alert_route',
      eventType: 'inbox.urgent',
      channelId: 7,
      targetPlatformChannelId: 'C123',
      targetDisplayName: '#alerts',
    };
    const t = gateTools([tool], {
      access: { assertCan: jest.fn().mockResolvedValue('OWNER') },
      confirmBeforeSend: true,
    })[0].handler;
    const card = (await t(args, CTX)) as ConfirmCard;
    expect(isConfirmCard(card)).toBe(true);
    expect(card.questions[0].question).toContain('#alerts');
    expect(deps.routes.create).not.toHaveBeenCalled();
    await t(args, APPROVED);
    expect(deps.routes.create).toHaveBeenCalledTimes(1);
  });
});

describe('integrations', () => {
  function setup() {
    const deps = {
      channels: {
        getWorkspaceChannels: jest.fn().mockResolvedValue([
          {
            id: 1,
            platform: 'google_drive',
            accountName: 'me@gmail',
            connectionStatus: 'connected',
          },
          {
            id: 2,
            platform: 'instagram',
            accountName: 'acme',
            connectionStatus: 'connected',
          },
        ]),
      },
      disconnects: { disconnect: jest.fn().mockResolvedValue({}) },
      calendars: {
        assertWorkspaceAccess: jest.fn().mockResolvedValue(undefined),
        backfillWorkspace: jest.fn().mockResolvedValue(undefined),
      },
    };
    const [tool] = createIntegrationsTools(deps as unknown as IntegrationsDeps);
    return { deps, tool };
  }

  it('disconnect is R2 channels:connect, always confirmed; resync is R1 behind calendar:sync', () => {
    const { tool } = setup();
    expect(policyFor(tool.policy!, { action: 'disconnect' })).toMatchObject({
      access: 'channels:connect',
      risk: 'R2',
      alwaysConfirm: true,
      bridge: 'web-only',
    });
    expect(policyFor(tool.policy!, { action: 'resync_calendars' })).toEqual({
      access: 'channels:manage',
      risk: 'R1',
      features: [{ plan: 'calendar:sync' }],
    });
  });

  it('lists integrations only, never a social channel', async () => {
    const { tool } = setup();
    const out = (await gated(tool)({ action: 'list' }, CTX)) as {
      integrations: { integrationId: number }[];
    };
    expect(out.integrations.map((i) => i.integrationId)).toEqual([1]);
  });

  it('a disconnect waits for approval, then removes that integration', async () => {
    const { tool, deps } = setup();
    const t = gated(tool);
    const card = (await t(
      { action: 'disconnect', integrationId: 1 },
      CTX,
    )) as ConfirmCard;
    expect(card.questions[0].question).toContain('Google Drive');
    expect(deps.disconnects.disconnect).not.toHaveBeenCalled();
    await t({ action: 'disconnect', integrationId: 1 }, APPROVED);
    expect(deps.disconnects.disconnect).toHaveBeenCalledWith('ws-1', 1, 'u1', {
      deleteHistory: false,
    });
  });

  it('refuses to disconnect a social channel through this tool, approved or not', async () => {
    const { tool, deps } = setup();
    await expect(
      gated(tool)({ action: 'disconnect', integrationId: 2 }, CTX),
    ).rejects.toThrow(/integration/);
    await expect(
      gated(tool)({ action: 'disconnect', integrationId: 2 }, APPROVED),
    ).rejects.toThrow(/integration/);
    expect(deps.disconnects.disconnect).not.toHaveBeenCalled();
  });

  it('connect is a handoff: no OAuth link from chat', async () => {
    const { tool, deps } = setup();
    const out = await gated(tool)(
      { action: 'connect', platform: 'dropbox' },
      CTX,
    );
    expect(out).toMatchObject({
      handoff: true,
      destination: 'settings-integrations',
    });
    expect(JSON.stringify(out)).not.toMatch(/https?:\/\//);
    for (const m of mocksOf(deps)) expect(m).not.toHaveBeenCalled();
  });
});

describe('maestro_settings', () => {
  function setup() {
    const deps = {
      getTone: jest.fn().mockResolvedValue('simple'),
      setTone: jest.fn().mockResolvedValue(undefined),
      getUsage: jest.fn().mockResolvedValue({ used: 1 }),
      getKeyStatus: jest
        .fn()
        .mockResolvedValue({
          hasOwnKey: true,
          hint: 'sk-ant-…4f2a',
          setAt: '2026-12-01',
        }),
      removeKey: jest.fn().mockResolvedValue({ hasOwnKey: false }),
      listBridges: jest.fn().mockResolvedValue([]),
      disconnectWhatsAppAgent: jest.fn().mockResolvedValue({ agent: null }),
    };
    const [tool] = createMaestroSettingsTools(
      deps as unknown as MaestroSettingsDeps,
    );
    return { deps, tool };
  }

  it('policies', () => {
    const { tool } = setup();
    const p = (action: string) => policyFor(tool.policy!, { action });
    expect(p('set_tone')).toEqual({ access: 'self', risk: 'R1' });
    expect(p('usage')).toEqual({ access: 'analytics:view', risk: 'R0' });
    expect(p('key_status')).toEqual({ access: 'billing:manage', risk: 'R0' });
    expect(p('remove_key')).toMatchObject({
      access: 'billing:manage',
      risk: 'R2',
      alwaysConfirm: true,
      bridge: 'web-only',
    });
    expect(p('disconnect_whatsapp_agent')).toMatchObject({
      access: 'self',
      risk: 'R2',
      alwaysConfirm: true,
      bridge: 'web-only',
    });
  });

  it('model and web search are client actions the app applies', async () => {
    const { tool } = setup();
    expect(
      await gated(tool)(
        { action: 'set_model', value: 'claude-sonnet-4-6' },
        CTX,
      ),
    ).toEqual({
      kind: 'client_action',
      action: 'set_maestro_model',
      value: 'claude-sonnet-4-6',
    });
    const bad = (await gated(tool)(
      { action: 'set_model', value: 'gpt-9' } as never,
      CTX,
    )) as Record<string, unknown>;
    expect(bad.kind).toBeUndefined();
    expect(
      await gated(tool)({ action: 'set_web_search', value: false }, CTX),
    ).toEqual({
      kind: 'client_action',
      action: 'set_web_search',
      value: false,
    });
  });

  it('key status never carries the key hint', async () => {
    const { tool } = setup();
    const out = await gated(tool)({ action: 'key_status' }, CTX);
    expect(JSON.stringify(out)).not.toContain('sk-ant');
  });

  it.each([
    ['remove_key', 'removeKey'],
    ['disconnect_whatsapp_agent', 'disconnectWhatsAppAgent'],
  ] as const)('%s waits for the server’s approval', async (action, method) => {
    const { tool, deps } = setup();
    const t = gated(tool);
    const card = (await t(
      { action, confirmed: true } as never,
      CTX,
    )) as ConfirmCard;
    expect(isConfirmCard(card)).toBe(true);
    expect(deps[method]).not.toHaveBeenCalled();
    await t({ action }, APPROVED);
    expect(deps[method]).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['set_key', 'maestro-key'],
    ['link_bridge', 'maestro-bridges'],
    ['ask_before_acting', 'maestro-settings'],
  ])(
    '%s (R3) is a handoff and touches nothing',
    async (action, destination) => {
      const { tool, deps } = setup();
      expect(await gated(tool)({ action }, APPROVED)).toMatchObject({
        handoff: true,
        destination,
      });
      for (const m of mocksOf(deps)) expect(m).not.toHaveBeenCalled();
    },
  );
});

describe('help', () => {
  function setup() {
    const deps = {
      feedback: { create: jest.fn().mockResolvedValue({}) },
      users: {
        findOne: jest
          .fn()
          .mockResolvedValue({ name: 'Me', email: 'me@x.test' }),
      },
      supportEmail: 'support@schedura.ai',
    };
    const [tool] = createHelpTools(deps as unknown as HelpDeps);
    return { deps, tool };
  }

  it('a support email is a draft, never sent', async () => {
    const { tool, deps } = setup();
    const out = await gated(tool)(
      {
        action: 'draft_support_email',
        topic: 'Posts failing',
        details: 'IG fails',
      },
      CTX,
    );
    expect(out).toMatchObject({
      draft: true,
      sent: false,
      to: 'support@schedura.ai',
      subject: 'Posts failing',
    });
    expect(deps.feedback.create).not.toHaveBeenCalled();
    expect(policyFor(tool.policy!, { action: 'draft_support_email' })).toEqual({
      access: 'read',
      risk: 'R0',
    });
  });

  it('feedback is an R1 self write, validated like the REST route', async () => {
    const { tool, deps } = setup();
    expect(policyFor(tool.policy!, { action: 'send_feedback' })).toEqual({
      access: 'self',
      risk: 'R1',
    });
    const bad = await gated(tool)(
      { action: 'send_feedback', rating: 9 } as never,
      CTX,
    );
    expect(bad).toMatchObject({ sent: false });
    expect(deps.feedback.create).not.toHaveBeenCalled();
    await gated(tool)(
      { action: 'send_feedback', type: 'maestro', rating: 4, comment: 'nice' },
      CTX,
    );
    expect(deps.feedback.create).toHaveBeenCalledWith(
      { type: 'maestro', rating: 4, comment: 'nice' },
      'u1',
    );
  });
});
