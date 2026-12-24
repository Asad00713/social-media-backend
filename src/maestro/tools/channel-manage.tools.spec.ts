import { NotFoundException } from '@nestjs/common';
import type { ToolContext } from '../maestro.types';
import { gateTools, policyOf } from './capability-gate';
import { isConfirmCard, type ConfirmCard } from './confirm';
import { policyFor, type ToolPolicy } from './tool-policy';
import {
  CHANNEL_MANAGE_ACTIONS,
  createChannelManageTools,
} from './channel-manage.tools';
import { createDiscordInboxTools } from './discord-inbox.tools';

// ---------------------------------------------------------------------------
// Fixtures

const WS = 'ws1';
/** A channel id that exists only in another workspace. */
const FOREIGN = 999;

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    userId: 'u1',
    workspaceId: WS,
    role: 'ADMIN',
    turn: { tainted: false },
    ...over,
  };
}

function channel(over: Record<string, unknown> = {}) {
  return {
    id: 7,
    platform: 'instagram',
    platformAccountId: 'ig-7',
    accountName: 'brand.official',
    nickname: 'Brand IG',
    displayName: 'Brand IG',
    showInSidebar: false,
    connectionStatus: 'connected',
    metadata: {},
    ...over,
  };
}

/** Each service a mock; a foreign id is "not found", as the services do. */
function makeDeps(rows: Record<number, ReturnType<typeof channel>> = {}) {
  const byId: Record<number, ReturnType<typeof channel>> = {
    7: channel(),
    8: channel({
      id: 8,
      platform: 'youtube',
      accountName: 'Brand TV',
      nickname: null,
      displayName: 'Brand TV',
    }),
    9: channel({ id: 9, connectionStatus: 'disconnected' }),
    ...rows,
  };
  return {
    channels: {
      getChannelById: jest.fn(async (id: number, ws: string) => {
        if (ws !== WS || !byId[id]) {
          throw new NotFoundException('Channel not found');
        }
        return byId[id];
      }),
      getWorkspaceChannels: jest.fn(async (ws: string) =>
        ws === WS ? Object.values(byId) : [],
      ),
      reorderChannels: jest.fn(async () => undefined),
      getAccessToken: jest.fn(async () => 'token'),
    },
    pauses: {
      pause: jest.fn(async () => ({
        pausedAt: '2026-12-24T10:00:00.000Z',
        pausedBy: null,
        heldCount: 3,
      })),
      resume: jest.fn(async () => ({ resumedCount: 3 })),
      countScheduled: jest.fn(async () => 3),
    },
    settings: {
      update: jest.fn(async (_ws: string, id: number, dto: object) => ({
        ...byId[id],
        ...dto,
      })),
    },
    disconnects: {
      disconnect: jest.fn(async () => ({
        outcome: 'disconnected',
        channelId: 7,
        restoreUntil: '2026-12-24T10:10:00.000Z',
        historyKept: true,
        pausedCount: 3,
      })),
      restore: jest.fn(async () => ({
        channelId: 9,
        connectionStatus: 'connected',
        resumedCount: 1,
        overdueCount: 0,
        missedCount: 0,
        stillPausedCount: 0,
      })),
    },
    analytics: {
      requestManualRefresh: jest.fn(async () => ({
        accepted: true,
        reason: 'accepted',
        nextAllowedAt: null,
      })),
    },
    youtubeData: {
      deleteAllYoutubeData: jest.fn(async () => ({ comments: 4 })),
      deactivateChannel: jest.fn(async () => undefined),
    },
    googleRevoke: {
      revokeIfLastGoogleChannel: jest.fn(async () => undefined),
    },
    discord: {
      listGuildChannels: jest.fn(async () => [
        { id: 'd1', name: 'general' },
        { id: 'd2', name: 'support' },
      ]),
      saveInboxChannels: jest.fn(
        async (_row: number, _guild: string, ids: string[]) => ids,
      ),
    },
  };
}
type Deps = ReturnType<typeof makeDeps>;

/** A role check that allows only the listed capabilities. */
function fakeAccess(allowed: string[]) {
  return {
    assertCan: jest.fn(async (_ws: string, _u: string, cap: string) => {
      if (!allowed.includes(cap)) throw new NotFoundException('no');
    }),
  };
}

const ADMIN = ['channels:manage', 'channels:connect', 'inbox:view'];
const MEMBER = ['channels:manage', 'inbox:view'];

function gated(
  d: Deps,
  opts: { allowed?: string[]; confirmBeforeSend?: boolean } = {},
) {
  const access = fakeAccess(opts.allowed ?? ADMIN);
  const tools = gateTools(
    [
      ...createChannelManageTools(d as never),
      ...createDiscordInboxTools(d as never),
    ],
    {
      access: access as never,
      confirmBeforeSend: opts.confirmBeforeSend ?? true,
    },
  );
  const run = (name: string, args: Record<string, unknown>, c = ctx()) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(args, c);
  };
  return { run, access };
}

function card(result: unknown): ConfirmCard {
  expect(isConfirmCard(result)).toBe(true);
  return result as ConfirmCard;
}

function policyOfAction(
  tools: ReturnType<typeof createChannelManageTools>,
  args: Record<string, unknown>,
): ToolPolicy {
  return policyFor(policyOf(tools[0])!, args);
}

// ---------------------------------------------------------------------------

describe('channel_manage policies', () => {
  const tools = createChannelManageTools(makeDeps() as never);

  it.each([
    ['refresh', 'channels:manage', 'R1'],
    ['rename', 'channels:manage', 'R1'],
    ['pin_to_sidebar', 'channels:manage', 'R1'],
    ['unpin_from_sidebar', 'channels:manage', 'R1'],
    ['reorder', 'channels:manage', 'R1'],
    ['pause', 'channels:connect', 'R2'],
    ['resume', 'channels:connect', 'R2'],
    ['disconnect', 'channels:connect', 'R2'],
    ['restore', 'channels:connect', 'R2'],
    ['delete_history', 'channels:connect', 'R2'],
    ['purge_youtube_data', 'channels:connect', 'R2'],
  ])('%s needs %s at %s, as its REST route', (action, access, risk) => {
    const p = policyOfAction(tools, { action });
    expect([p.access, p.risk]).toEqual([access, risk]);
  });

  it('covers every action it accepts', () => {
    for (const action of CHANNEL_MANAGE_ACTIONS) {
      expect(policyOfAction(tools, { action })).toBeDefined();
    }
  });

  it.each(['disconnect', 'restore', 'delete_history', 'purge_youtube_data'])(
    '%s always confirms, in the web app only',
    (action) => {
      const p = policyOfAction(tools, { action });
      expect(p.alwaysConfirm).toBe(true);
      expect(p.bridge ?? 'web-only').toBe('web-only');
      expect(p.confirm).toBeDefined();
    },
  );

  it.each(['pause', 'resume'])(
    '%s follows the confirm setting (not alwaysConfirm)',
    (action) => {
      expect(policyOfAction(tools, { action }).alwaysConfirm).not.toBe(true);
    },
  );

  it.each(['nuke', 'constructor', 'toString', '__proto__'])(
    'an unknown action (%s) takes the strictest policy',
    (action) => {
      const p = policyOfAction(tools, { action });
      expect(p.access).toBe('channels:connect');
      expect(p.risk).toBe('R2');
      expect(p.alwaysConfirm).toBe(true);
    },
  );
});

describe('channel_manage: another workspace', () => {
  it.each([
    'refresh',
    'rename',
    'pin_to_sidebar',
    'pause',
    'disconnect',
    'restore',
    'delete_history',
    'purge_youtube_data',
  ])(
    '%s refuses a foreign channel id before acting or carding',
    async (action) => {
      const d = makeDeps();
      const { run } = gated(d, { confirmBeforeSend: true });
      await expect(
        run('channel_manage', { action, channelId: FOREIGN, nickname: 'x' }),
      ).rejects.toThrow(/Channel not found/);
      expect(d.settings.update).not.toHaveBeenCalled();
      expect(d.pauses.pause).not.toHaveBeenCalled();
      expect(d.disconnects.disconnect).not.toHaveBeenCalled();
      expect(d.disconnects.restore).not.toHaveBeenCalled();
      expect(d.analytics.requestManualRefresh).not.toHaveBeenCalled();
      expect(d.youtubeData.deleteAllYoutubeData).not.toHaveBeenCalled();
    },
  );

  it('refuses a foreign id even on an approved release', async () => {
    const d = makeDeps();
    const { run } = gated(d);
    await expect(
      run(
        'channel_manage',
        { action: 'disconnect', channelId: FOREIGN },
        ctx({ approved: true }),
      ),
    ).rejects.toThrow(/Channel not found/);
    expect(d.disconnects.disconnect).not.toHaveBeenCalled();
  });

  it('reorder refuses a list with a foreign id and reorders nothing', async () => {
    const d = makeDeps();
    const { run } = gated(d);
    await expect(
      run('channel_manage', { action: 'reorder', channelIds: [7, FOREIGN, 8] }),
    ).rejects.toThrow(/999/);
    expect(d.channels.reorderChannels).not.toHaveBeenCalled();
  });

  it('reorder passes this workspace and the order given', async () => {
    const d = makeDeps();
    const { run } = gated(d);
    await run('channel_manage', { action: 'reorder', channelIds: [8, 7] });
    expect(d.channels.reorderChannels).toHaveBeenCalledWith(WS, [8, 7]);
  });
});

describe('channel_manage: cards', () => {
  it('disconnect cards even with the confirm setting off, and does nothing', async () => {
    const d = makeDeps();
    const { run } = gated(d, { confirmBeforeSend: false });
    const c = card(
      await run('channel_manage', { action: 'disconnect', channelId: 7 }),
    );
    expect(d.disconnects.disconnect).not.toHaveBeenCalled();
    expect(c.alwaysConfirm).toBe(true);
    expect(c.approval).toBe('web-only');
    const text = c.questions[0].question;
    // Named from the database, with what happens to the team's posts.
    expect(text).toContain('Brand IG');
    expect(text).toContain('Instagram');
    expect(text).toMatch(/stop publishing/);
    expect(text).toContain('3 scheduled posts');
  });

  it.each(['restore', 'delete_history', 'purge_youtube_data'])(
    '%s cards with the confirm setting off',
    async (action) => {
      const d = makeDeps();
      const { run } = gated(d, { confirmBeforeSend: false });
      const channelId =
        action === 'restore' ? 9 : action === 'purge_youtube_data' ? 8 : 7;
      card(await run('channel_manage', { action, channelId }));
      expect(d.disconnects.disconnect).not.toHaveBeenCalled();
      expect(d.disconnects.restore).not.toHaveBeenCalled();
      expect(d.youtubeData.deleteAllYoutubeData).not.toHaveBeenCalled();
    },
  );

  it('pause runs without a card when the confirm setting is off', async () => {
    const d = makeDeps();
    const { run } = gated(d, { confirmBeforeSend: false });
    const r = await run('channel_manage', { action: 'pause', channelId: 7 });
    expect(isConfirmCard(r)).toBe(false);
    expect(d.pauses.pause).toHaveBeenCalledWith(WS, 7, 'u1');
  });

  it('pause cards when the confirm setting is on', async () => {
    const d = makeDeps();
    const { run } = gated(d, { confirmBeforeSend: true });
    card(await run('channel_manage', { action: 'pause', channelId: 7 }));
    expect(d.pauses.pause).not.toHaveBeenCalled();
  });

  it('a model-passed confirmed:true does not release a disconnect', async () => {
    const d = makeDeps();
    const { run } = gated(d, { confirmBeforeSend: false });
    card(
      await run('channel_manage', {
        action: 'disconnect',
        channelId: 7,
        confirmed: true,
      }),
    );
    expect(d.disconnects.disconnect).not.toHaveBeenCalled();
  });

  it('purge_youtube_data refuses a channel that is not YouTube, with no card', async () => {
    const d = makeDeps();
    const { run } = gated(d);
    await expect(
      run('channel_manage', { action: 'purge_youtube_data', channelId: 7 }),
    ).rejects.toThrow(/not a YouTube channel/);
  });

  it('restore refuses a channel that is not disconnected, with no card', async () => {
    const d = makeDeps();
    const { run } = gated(d);
    await expect(
      run('channel_manage', { action: 'restore', channelId: 7 }),
    ).rejects.toThrow(/nothing to undo/);
  });
});

describe('channel_manage: released actions', () => {
  const approved = ctx({ approved: true });

  it('disconnect keeps the history; delete_history asks for it gone', async () => {
    const d = makeDeps();
    const { run } = gated(d);
    await run(
      'channel_manage',
      { action: 'disconnect', channelId: 7 },
      approved,
    );
    await run(
      'channel_manage',
      { action: 'delete_history', channelId: 7 },
      approved,
    );
    expect(d.disconnects.disconnect.mock.calls).toEqual([
      [WS, 7, 'u1', { deleteHistory: false }],
      [WS, 7, 'u1', { deleteHistory: true }],
    ]);
  });

  it('restore goes through the service that enforces the channel-slot limit', async () => {
    const d = makeDeps();
    const { run } = gated(d);
    await run('channel_manage', { action: 'restore', channelId: 9 }, approved);
    expect(d.disconnects.restore).toHaveBeenCalledWith(WS, 9);
  });

  it('purge deletes, revokes, then deactivates the channel last', async () => {
    const d = makeDeps();
    const order: string[] = [];
    d.youtubeData.deleteAllYoutubeData.mockImplementation(async () => {
      order.push('delete');
      return { comments: 4 };
    });
    d.googleRevoke.revokeIfLastGoogleChannel.mockImplementation(async () => {
      order.push('revoke');
    });
    d.youtubeData.deactivateChannel.mockImplementation(async () => {
      order.push('deactivate');
    });
    const { run } = gated(d);
    await run(
      'channel_manage',
      { action: 'purge_youtube_data', channelId: 8 },
      approved,
    );
    expect(order).toEqual(['delete', 'revoke', 'deactivate']);
  });

  it('a member (no channels:connect) cannot pause, even released', async () => {
    const d = makeDeps();
    const { run } = gated(d, { allowed: MEMBER });
    await expect(
      run('channel_manage', { action: 'pause', channelId: 7 }, approved),
    ).rejects.toThrow(/role/);
    expect(d.pauses.pause).not.toHaveBeenCalled();
  });

  it('a member can rename; an empty nickname clears it', async () => {
    const d = makeDeps();
    const { run } = gated(d, { allowed: MEMBER });
    await run('channel_manage', {
      action: 'rename',
      channelId: 7,
      nickname: '  ',
    });
    expect(d.settings.update).toHaveBeenCalledWith(WS, 7, { nickname: null });
  });

  it('refuses a nickname with control characters', async () => {
    const d = makeDeps();
    const { run } = gated(d);
    await expect(
      run('channel_manage', {
        action: 'rename',
        channelId: 7,
        nickname: 'Brand\u0007',
      }),
    ).rejects.toThrow(/control characters/);
    expect(d.settings.update).not.toHaveBeenCalled();
  });

  it('pin and unpin set showInSidebar', async () => {
    const d = makeDeps();
    const { run } = gated(d);
    await run('channel_manage', { action: 'pin_to_sidebar', channelId: 7 });
    await run('channel_manage', { action: 'unpin_from_sidebar', channelId: 7 });
    expect(d.settings.update.mock.calls).toEqual([
      [WS, 7, { showInSidebar: true }],
      [WS, 7, { showInSidebar: false }],
    ]);
  });
});

// ---------------------------------------------------------------------------

describe('discord_inbox_channels', () => {
  function discordDeps() {
    return makeDeps({
      20: channel({
        id: 20,
        platform: 'discord',
        platformAccountId: 'guild-1',
        accountName: 'Brand server',
        displayName: 'Brand server',
        metadata: { inboxChannelIds: ['d2'] },
      }),
    });
  }

  it('list is R0 inbox:view, set is R1 channels:manage, both behind the Discord launch', () => {
    const [tool] = createDiscordInboxTools(discordDeps() as never);
    const list = policyFor(policyOf(tool)!, { action: 'list' });
    const set = policyFor(policyOf(tool)!, { action: 'set' });
    expect([list.access, list.risk]).toEqual(['inbox:view', 'R0']);
    expect([set.access, set.risk]).toEqual(['channels:manage', 'R1']);
    for (const p of [list, set]) {
      expect(p.features).toContainEqual({ launch: 'discord' });
    }
  });

  it('lists which channels feed the inbox', async () => {
    const d = discordDeps();
    const { run } = gated(d);
    const r = (await run('discord_inbox_channels', {
      action: 'list',
      channelId: 20,
    })) as { channels: { id: string; feedsInbox: boolean }[] };
    expect(r.channels).toEqual([
      { id: 'd1', name: 'general', feedsInbox: false },
      { id: 'd2', name: 'support', feedsInbox: true },
    ]);
  });

  it('refuses a channel id of another workspace', async () => {
    const d = discordDeps();
    const { run } = gated(d);
    await expect(
      run('discord_inbox_channels', {
        action: 'set',
        channelId: FOREIGN,
        channelIds: ['d1'],
      }),
    ).rejects.toThrow(/Channel not found/);
    expect(d.discord.saveInboxChannels).not.toHaveBeenCalled();
  });

  it('refuses a channel that is not Discord', async () => {
    const d = discordDeps();
    const { run } = gated(d);
    await expect(
      run('discord_inbox_channels', {
        action: 'set',
        channelId: 7,
        channelIds: ['d1'],
      }),
    ).rejects.toThrow(/not a Discord server/);
    expect(d.discord.saveInboxChannels).not.toHaveBeenCalled();
  });

  it('refuses ids that are not text channels of that server', async () => {
    const d = discordDeps();
    const { run } = gated(d);
    await expect(
      run('discord_inbox_channels', {
        action: 'set',
        channelId: 20,
        channelIds: ['d1', 'other-guild-channel'],
      }),
    ).rejects.toThrow(/other-guild-channel/);
    expect(d.discord.saveInboxChannels).not.toHaveBeenCalled();
  });

  it('saves on the server row of this workspace', async () => {
    const d = discordDeps();
    const { run } = gated(d, { allowed: MEMBER });
    await run('discord_inbox_channels', {
      action: 'set',
      channelId: 20,
      channelIds: ['d1'],
    });
    expect(d.discord.saveInboxChannels).toHaveBeenCalledWith(20, 'guild-1', [
      'd1',
    ]);
  });
});
