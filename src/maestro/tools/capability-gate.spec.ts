import { NotFoundException } from '@nestjs/common';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { assembleMaestroTools, isMaestroSlackEnabled } from './assemble';
import {
  TAINT_WARNING,
  TOOL_POLICY,
  gateTools,
  policyOf,
  type GateDeps,
} from './capability-gate';
import { roleCan } from '../../workspace-members/role-capabilities';
import { runTool } from './run-tool';
import { CANCEL_LABEL, confirmCard, type ConfirmCard } from './confirm';
import { CARD_RAISED_AT, policyFor, type ToolPolicy } from './tool-policy';
import type { ToolFeatureChecker } from './tool-features.types';

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    userId: 'u1',
    workspaceId: 'ws1',
    turn: { tainted: false },
    ...over,
  };
}

/** Every service stubbed: the factories only close over them. */
function stubDeps() {
  const s = {} as never;
  return {
    users: s,
    workspaces: s,
    unsplash: s,
    pexels: s,
    imageGeneration: s,
    exportFile: s,
    viewMedia: s,
    tavily: s,
    discord: s,
    slack: s,
    inbox: s,
    conversations: s,
    posts: s,
    channels: s,
    campaigns: s,
    scheduledMessages: s,
    drips: s,
    collab: s,
    library: {
      items: s,
      templates: s,
      snippets: s,
      links: s,
      categories: s,
    },
    libraryManage: s,
    cloudImport: s,
    brand: s,
    home: s,
    insights: s,
    reports: s,
    // Assembled too, so its tools are held to the classification test.
    compose: s,
    // The inbox action tools are classified too.
    inboxActions: s,
    account: s,
    channelAdmin: s,
  };
}

/** The widest tool set: web search, navigation and Slack all on. */
function allTools(): AgentToolDefinition[] {
  return assembleMaestroTools(stubDeps(), {
    webSearchEnabled: true,
    canNavigate: true,
    slackEnabled: true,
  });
}

/** An access service that only lets roles holding `allowed` through. */
function fakeAccess(allowed: string[]) {
  return {
    assertCan: jest.fn(async (_ws: string, _u: string, cap: string) => {
      if (!allowed.includes(cap)) throw new NotFoundException('Not found');
      return 'MEMBER' as const;
    }),
  };
}

const VIEWER = [
  'posts:view',
  'posts:comment',
  'inbox:view',
  'analytics:view',
  'team:view',
];
const MEMBER = [
  ...VIEWER,
  'posts:draft',
  'posts:publish',
  'inbox:reply',
  'channels:manage',
];

function deps(over: Partial<GateDeps> = {}): GateDeps {
  return {
    access: fakeAccess(MEMBER),
    confirmBeforeSend: true,
    ...over,
  };
}

/** A tool whose handler does the work (no card of its own). */
function fakeTool(
  name: string,
  policy?: AgentToolDefinition['policy'],
): AgentToolDefinition & { handler: jest.Mock } {
  return {
    name,
    description: name,
    inputSchema: {},
    handler: jest.fn(async () => ({ ok: true })),
    ...(policy ? { policy } : {}),
  };
}

/**
 * A legacy outward tool: returns its own card unless `confirmed` is true,
 * exactly like the real send/publish handlers built with the setting on.
 */
function legacyOutward(
  name: string,
): AgentToolDefinition & { handler: jest.Mock; sent: jest.Mock } {
  const sent = jest.fn();
  return {
    name,
    description: name,
    inputSchema: {},
    sent,
    handler: jest.fn(async (args: Record<string, unknown>) => {
      if (args.confirmed !== true) return confirmCard('Send it?', 'Yes, send');
      sent(args);
      return { ok: true, sent: true };
    }),
  };
}

function resolved(name: string, args: Record<string, unknown> = {}) {
  const p = TOOL_POLICY[name];
  if (!p) throw new Error(`no policy for ${name}`);
  return policyFor(p, args);
}

const R2_TOOLS = Object.keys(TOOL_POLICY).filter(
  (n) => resolved(n).risk === 'R2',
);
const CAPABILITY_TOOLS = Object.keys(TOOL_POLICY).filter((n) => {
  const a = resolved(n).access;
  return a !== 'read' && a !== 'self';
});

describe('every Maestro tool has a policy', () => {
  it('has a policy for every assembled tool, and no stale entries', () => {
    const tools = allTools();
    const names = tools.map((t) => t.name);
    const unclassified = tools
      .filter((t) => policyOf(t) === undefined)
      .map((t) => t.name);
    const stale = Object.keys(TOOL_POLICY).filter((n) => !names.includes(n));
    expect(unclassified).toEqual([]);
    expect(stale).toEqual([]);
  });

  it('covers the Slack, web and navigate variants (assembled only when on)', () => {
    const names = allTools().map((t) => t.name);
    for (const n of [
      'send_slack_message',
      'delete_slack_message',
      'web_search',
      'navigate_to',
    ]) {
      expect(names).toContain(n);
      expect(TOOL_POLICY[n]).toBeDefined();
    }
  });

  // The exact shape of every non-read entry, spelled out so a silent
  // downgrade (R2 → R1, alwaysConfirm dropped, a delete released by a typed
  // "yes" on a bridge) fails here rather than hiding in the table.
  it.each([
    ['publish_post', 'posts:publish', 'R2', false, 'typed-yes'],
    ['create_template', 'posts:draft', 'R1', false, undefined],
    ['create_snippet', 'posts:draft', 'R1', false, undefined],
    ['save_link', 'posts:draft', 'R1', false, undefined],
    ['send_discord_message', 'inbox:reply', 'R2', false, 'typed-yes'],
    ['send_discord_dm', 'inbox:reply', 'R2', false, 'typed-yes'],
    ['delete_discord_message', 'inbox:reply', 'R2', true, 'web-only'],
    ['create_discord_channel', 'channels:manage', 'R2', false, 'web-only'],
    ['send_slack_message', 'inbox:reply', 'R2', false, 'typed-yes'],
    ['send_slack_dm', 'inbox:reply', 'R2', false, 'typed-yes'],
    ['delete_slack_message', 'inbox:reply', 'R2', true, 'web-only'],
    ['create_slack_channel', 'channels:manage', 'R2', false, 'web-only'],
    ['send_telegram_message', 'inbox:reply', 'R2', false, 'typed-yes'],
    ['send_whatsapp_message', 'inbox:reply', 'R2', false, 'typed-yes'],
  ])('%s is %s / %s', (name, access, risk, always, bridge) => {
    const p = resolved(name);
    expect(p.access).toBe(access);
    expect(p.risk).toBe(risk);
    expect(p.alwaysConfirm === true).toBe(always);
    expect(p.bridge).toBe(bridge);
  });

  it.each([
    'list_posts',
    'get_post',
    'list_campaigns',
    'get_campaign',
    'list_channels',
    'get_channel_stats',
    'connect_channel',
    'get_inbox_summary',
    'list_conversations',
    'get_conversation',
    'read_discord_messages',
    'read_slack_messages',
    'read_telegram_messages',
    'read_whatsapp_messages',
    'search_library',
    'list_scheduled',
    'search_media',
    'web_search',
    'navigate_to',
    'ask_user',
  ])('%s is a read (R0, any member)', (name) => {
    expect(resolved(name)).toMatchObject({ access: 'read', risk: 'R0' });
  });

  // Declared inline, so the table above does not hold them: read from the
  // assembled definitions, exactly as the gate does.
  it.each([
    ['show_chart', 'read', 'R0'],
    ['platform_requirements', 'read', 'R0'],
    ['view_media', 'read', 'R0'],
    ['export_file', 'read', 'R1'],
    ['update_plan', 'read', 'R0'],
  ])('%s is %s / %s, declared inline, never tainting', (name, access, risk) => {
    const t = allTools().find((x) => x.name === name);
    expect(t).toBeDefined();
    expect(t!.policy).toBeDefined();
    expect(TOOL_POLICY[name]).toBeUndefined();
    const p = policyFor(t!.policy!, {});
    expect(p).toEqual({ access, risk });
  });

  it('get_user_profile acts on the caller only', () => {
    expect(resolved('get_user_profile')).toMatchObject({
      access: 'self',
      risk: 'R0',
    });
  });

  it.each([
    'list_conversations',
    'get_conversation',
    'read_discord_messages',
    'read_slack_messages',
    'read_telegram_messages',
    'read_whatsapp_messages',
    'web_search',
  ])('%s taints the turn (outside content)', (name) => {
    expect(resolved(name).taints).toBe(true);
  });

  it('only those reads taint the turn', () => {
    const tainting = Object.keys(TOOL_POLICY).filter(
      (n) => resolved(n).taints === true,
    );
    expect(tainting.sort()).toEqual(
      [
        'list_conversations',
        'get_conversation',
        'read_discord_messages',
        'read_slack_messages',
        'read_telegram_messages',
        'read_whatsapp_messages',
        'web_search',
      ].sort(),
    );
  });

  it('every capability entry is one a viewer lacks and a member holds', () => {
    for (const name of CAPABILITY_TOOLS) {
      const cap = resolved(name).access as Parameters<typeof roleCan>[1];
      expect([name, roleCan('GUEST', cap)]).toEqual([name, false]);
      expect([name, roleCan('MEMBER', cap)]).toEqual([name, true]);
    }
  });

  it('every R2 action needs a capability, never just membership', () => {
    const weak = R2_TOOLS.filter((n) => {
      const a = resolved(n).access;
      return a === 'read' || a === 'self';
    });
    expect(weak).toEqual([]);
  });
});

describe('slack is not offered at launch', () => {
  it('the slack tools are not assembled by default', () => {
    const names = assembleMaestroTools(stubDeps(), {
      webSearchEnabled: true,
      canNavigate: true,
      slackEnabled: false,
    }).map((t) => t.name);
    expect(names.filter((n) => n.includes('slack'))).toEqual([]);
  });

  it('MAESTRO_SLACK_TOOLS must be exactly "true"', () => {
    expect(isMaestroSlackEnabled(undefined)).toBe(false);
    expect(isMaestroSlackEnabled('TRUE')).toBe(false);
    expect(isMaestroSlackEnabled('1')).toBe(false);
    expect(isMaestroSlackEnabled('true')).toBe(true);
  });
});

describe('gateTools: role checks', () => {
  it.each(CAPABILITY_TOOLS)(
    '%s: a viewer is refused and the handler never runs',
    async (name) => {
      const access = fakeAccess(VIEWER);
      const tool = fakeTool(name);
      const [gated] = gateTools([tool], deps({ access }));
      await expect(gated.handler({ a: 1 }, ctx())).rejects.toThrow(
        /does not allow/,
      );
      expect(access.assertCan).toHaveBeenCalledWith(
        'ws1',
        'u1',
        resolved(name).access,
      );
      expect(tool.handler).not.toHaveBeenCalled();
    },
  );

  it.each(CAPABILITY_TOOLS)(
    '%s: a member is let through to the handler',
    async (name) => {
      const access = fakeAccess(MEMBER);
      const tool = fakeTool(name);
      const [gated] = gateTools(
        [tool],
        deps({ access, confirmBeforeSend: false }),
      );
      await gated.handler({ a: 1 }, ctx({ approved: true }));
      expect(access.assertCan).toHaveBeenCalledWith(
        'ws1',
        'u1',
        resolved(name).access,
      );
      expect(tool.handler).toHaveBeenCalled();
    },
  );

  it('READ tools never consult access and keep working for a viewer', async () => {
    const access = fakeAccess([]);
    const tool = fakeTool('list_posts');
    const [gated] = gateTools([tool], deps({ access }));
    await expect(gated.handler({}, ctx())).resolves.toEqual({ ok: true });
    expect(access.assertCan).not.toHaveBeenCalled();
  });

  it('a genuine handler error is not rewritten into a permission message', async () => {
    const tool = fakeTool('create_template');
    tool.handler.mockRejectedValue(new Error('library is full'));
    const [gated] = gateTools([tool], deps());
    await expect(gated.handler({}, ctx())).rejects.toThrow('library is full');
  });

  it('the refusal comes back as a normal tool error result, not a crash', async () => {
    const tool = fakeTool('send_telegram_message');
    const [gated] = gateTools([tool], deps({ access: fakeAccess(VIEWER) }));
    const out = await runTool(gated, {}, ctx());
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.text).error).toMatch(/does not allow/);
    expect(tool.handler).not.toHaveBeenCalled();
  });

  it('keeps the tool definition (name, schema) untouched', () => {
    const tool = fakeTool('publish_post');
    const [gated] = gateTools([tool], deps());
    expect(gated.name).toBe('publish_post');
    expect(gated.description).toBe(tool.description);
    expect(gated.inputSchema).toBe(tool.inputSchema);
  });
});

describe('gateTools: deny by default', () => {
  it('a tool nobody classified is refused, and its handler never runs', async () => {
    const access = fakeAccess(MEMBER);
    const tool = fakeTool('brand_new_tool');
    const [gated] = gateTools([tool], deps({ access }));
    await expect(gated.handler({}, ctx())).rejects.toThrow(/no safety policy/);
    expect(tool.handler).not.toHaveBeenCalled();
  });

  it('an inline policy classifies a tool the table does not know', async () => {
    const tool = fakeTool('brand_new_tool', { access: 'read', risk: 'R0' });
    const [gated] = gateTools([tool], deps());
    await expect(gated.handler({}, ctx())).resolves.toEqual({ ok: true });
  });

  it('an inline policy wins over the table', async () => {
    // list_posts is a read in the table; inline, it needs a capability.
    const access = fakeAccess(VIEWER);
    const tool = fakeTool('list_posts', {
      access: 'posts:draft',
      risk: 'R1',
    });
    const [gated] = gateTools([tool], deps({ access }));
    await expect(gated.handler({}, ctx())).rejects.toThrow(/does not allow/);
  });

  it('a function policy is chosen from the call args', async () => {
    const tool = fakeTool('brand_new_tool', (args) =>
      args.action === 'delete'
        ? { access: 'posts:draft', risk: 'R2', alwaysConfirm: true }
        : { access: 'read', risk: 'R0' },
    );
    const [gated] = gateTools([tool], deps({ confirmBeforeSend: false }));
    await expect(gated.handler({ action: 'list' }, ctx())).resolves.toEqual({
      ok: true,
    });
    // The delete form is alwaysConfirm with no confirm text: an inline policy
    // cannot lean on its handler to build a card, so it is refused rather
    // than run unconfirmed.
    await expect(gated.handler({ action: 'delete' }, ctx())).rejects.toThrow(
      /cannot ask for confirmation/,
    );
    expect(tool.handler).toHaveBeenCalledTimes(1);
  });

  it('an inline R2 policy without confirm text still runs once approved', async () => {
    const tool = fakeTool('brand_new_tool', {
      access: 'posts:draft',
      risk: 'R2',
    });
    const [gated] = gateTools([tool], deps());
    await gated.handler({}, ctx({ approved: true }));
    expect(tool.handler).toHaveBeenCalledWith(
      { confirmed: true },
      expect.anything(),
    );
  });
});

describe('gateTools: only the server releases an R2 action', () => {
  it("a model's confirmed:true on the FIRST call still returns a card", async () => {
    const tool = legacyOutward('send_telegram_message');
    const [gated] = gateTools([tool], deps());

    const result = (await gated.handler(
      { message: 'hi', confirmed: true },
      ctx(),
    )) as ConfirmCard;

    expect(result.kind).toBe('question');
    expect(tool.sent).not.toHaveBeenCalled();
    // The handler never saw the model's flag.
    expect(tool.handler.mock.calls[0][0]).not.toHaveProperty('confirmed');
  });

  it('ctx.approved releases it, with confirmed injected for legacy handlers', async () => {
    const tool = legacyOutward('send_telegram_message');
    const [gated] = gateTools([tool], deps());

    await expect(
      gated.handler({ message: 'hi' }, ctx({ approved: true })),
    ).resolves.toEqual({ ok: true, sent: true });
    expect(tool.sent).toHaveBeenCalledWith({ message: 'hi', confirmed: true });
  });

  it('with the setting off, a normal R2 action runs without a card', async () => {
    const tool = legacyOutward('send_telegram_message');
    const [gated] = gateTools([tool], deps({ confirmBeforeSend: false }));

    await gated.handler({ message: 'hi' }, ctx());
    expect(tool.sent).toHaveBeenCalled();
  });

  it.each(['delete_discord_message', 'delete_slack_message'])(
    '%s (alwaysConfirm) shows a card even with the setting off',
    async (name) => {
      const tool = legacyOutward(name);
      const [gated] = gateTools([tool], deps({ confirmBeforeSend: false }));

      const result = (await gated.handler({ id: 'm1' }, ctx())) as ConfirmCard;

      expect(result.kind).toBe('question');
      expect(result.alwaysConfirm).toBe(true);
      expect(tool.sent).not.toHaveBeenCalled();
    },
  );

  it('an alwaysConfirm action is still released by ctx.approved', async () => {
    const tool = legacyOutward('delete_discord_message');
    const [gated] = gateTools([tool], deps({ confirmBeforeSend: false }));

    await gated.handler({ id: 'm1' }, ctx({ approved: true }));
    expect(tool.sent).toHaveBeenCalled();
  });

  it('a policy with confirm text gets a server-built card; the handler never runs', async () => {
    const policy: ToolPolicy = {
      access: 'posts:publish',
      risk: 'R2',
      bridge: 'typed-yes',
      confirm: (args) => ({
        summary: `Launch ${String(args.name)}?`,
        yesLabel: 'Yes, launch',
      }),
    };
    const tool = fakeTool('brand_new_launch', policy);
    const [gated] = gateTools([tool], deps());

    const card = (await gated.handler(
      { name: 'Spring' },
      ctx(),
    )) as ConfirmCard;

    expect(card.questions[0].question).toBe('Launch Spring?');
    expect(card.questions[0].options).toEqual(['Yes, launch', CANCEL_LABEL]);
    expect(card.approval).toBe('typed-yes');
    expect(tool.handler).not.toHaveBeenCalled();
  });

  it('marks how the card may be approved on a bridge', async () => {
    const send = legacyOutward('send_whatsapp_message');
    const del = legacyOutward('delete_discord_message');
    const create = legacyOutward('create_discord_channel');
    const [s, d, c] = gateTools([send, del, create], deps());

    expect(((await s.handler({}, ctx())) as ConfirmCard).approval).toBe(
      'typed-yes',
    );
    expect(((await d.handler({}, ctx())) as ConfirmCard).approval).toBe(
      'web-only',
    );
    expect(((await c.handler({}, ctx())) as ConfirmCard).approval).toBe(
      'web-only',
    );
  });

  it('the card still stamps a pending action through runTool', async () => {
    const tool = legacyOutward('send_telegram_message');
    const [gated] = gateTools([tool], deps());

    const out = await runTool(gated, { message: 'hi', confirmed: true }, ctx());
    const card = JSON.parse(out.text) as ConfirmCard;

    expect(card.pendingAction).toEqual({
      tool: 'send_telegram_message',
      args: { message: 'hi' },
      yesLabel: 'Yes, send',
    });
  });
});

describe('gateTools: R1 writes', () => {
  it.each(['create_template', 'create_snippet', 'save_link'])(
    '%s runs straight away, with no card, setting on',
    async (name) => {
      const tool = fakeTool(name);
      const [gated] = gateTools([tool], deps({ confirmBeforeSend: true }));

      await expect(gated.handler({ name: 'X' }, ctx())).resolves.toEqual({
        ok: true,
      });
      expect(tool.handler).toHaveBeenCalledWith(
        { name: 'X' },
        expect.anything(),
      );
    },
  );
});

describe('gateTools: taint', () => {
  it('a taints tool marks the turn, and a later card carries the warning', async () => {
    const read = fakeTool('read_whatsapp_messages');
    const send = legacyOutward('send_whatsapp_message');
    const [gatedRead, gatedSend] = gateTools([read, send], deps());
    const turnCtx = ctx();

    await gatedRead.handler({}, turnCtx);
    expect(turnCtx.turn?.tainted).toBe(true);

    const card = (await gatedSend.handler({}, turnCtx)) as ConfirmCard;
    expect(card.tainted).toBe(true);
    expect(card.questions[0].question).toContain(TAINT_WARNING);
    // The yes/no shape the pending-action stamp depends on is untouched.
    expect(card.questions[0].options).toEqual(['Yes, send', CANCEL_LABEL]);
  });

  it('an untainted turn gets a plain card', async () => {
    const send = legacyOutward('send_whatsapp_message');
    const [gated] = gateTools([send], deps());

    const card = (await gated.handler({}, ctx())) as ConfirmCard;
    expect(card.tainted).toBe(false);
    expect(card.questions[0].question).not.toContain(TAINT_WARNING);
  });

  it('a non-tainting read leaves the turn clean', async () => {
    const read = fakeTool('list_whatsapp_chats');
    const [gated] = gateTools([read], deps());
    const turnCtx = ctx();

    await gated.handler({}, turnCtx);
    expect(turnCtx.turn?.tainted).toBe(false);
  });

  it('a ctx with no turn object still records the taint', async () => {
    const read = fakeTool('web_search');
    const [gated] = gateTools([read], deps());
    const bare: ToolContext = { userId: 'u1', workspaceId: 'ws1' };

    await gated.handler({}, bare);
    expect(bare.turn?.tainted).toBe(true);
  });
});

describe('gateTools: plan and launch features', () => {
  const policy: ToolPolicy = {
    access: 'read',
    risk: 'R0',
    features: [{ launch: 'whatsapp' }],
  };

  it('throws the checker refusal and never runs the handler', async () => {
    const features: ToolFeatureChecker = {
      check: jest.fn(async () => 'WhatsApp is not open for your account yet.'),
    };
    const tool = fakeTool('brand_new_wa', policy);
    const [gated] = gateTools([tool], deps({ features }));

    await expect(gated.handler({}, ctx())).rejects.toThrow(
      'WhatsApp is not open for your account yet.',
    );
    expect(features.check).toHaveBeenCalledWith(
      [{ launch: 'whatsapp' }],
      expect.objectContaining({ userId: 'u1' }),
    );
    expect(tool.handler).not.toHaveBeenCalled();
  });

  it('runs the handler when the checker allows it', async () => {
    const features: ToolFeatureChecker = { check: jest.fn(async () => null) };
    const tool = fakeTool('brand_new_wa', policy);
    const [gated] = gateTools([tool], deps({ features }));

    await expect(gated.handler({}, ctx())).resolves.toEqual({ ok: true });
  });

  it('a tool with no features never consults the checker', async () => {
    const features: ToolFeatureChecker = { check: jest.fn(async () => 'no') };
    const tool = fakeTool('list_posts');
    const [gated] = gateTools([tool], deps({ features }));

    await expect(gated.handler({}, ctx())).resolves.toEqual({ ok: true });
    expect(features.check).not.toHaveBeenCalled();
  });
});

describe('gateTools: server-built cards', () => {
  const r2 = (confirm: ToolPolicy['confirm']): ToolPolicy => ({
    access: 'inbox:reply',
    risk: 'R2',
    bridge: 'typed-yes',
    confirm,
  });

  it('an async confirm that throws refuses: no card, the handler never runs', async () => {
    const tool = fakeTool(
      'inbox_reply',
      r2(async () => {
        throw new Error('The reply window closed.');
      }),
    );
    const [gated] = gateTools([tool], deps());
    await expect(gated.handler({}, ctx())).rejects.toThrow(
      'The reply window closed.',
    );
    expect(tool.handler).not.toHaveBeenCalled();
  });

  it('pins the server card time into the stored args, and passes it only on the approved run', async () => {
    const tool = fakeTool(
      'inbox_reply',
      r2(async () => ({ summary: 'Send?', yesLabel: 'Yes, send it' })),
    );
    const [gated] = gateTools([tool], deps());
    const card = (await gated.handler({ text: 'hi' }, ctx())) as ConfirmCard;

    expect(card.pendingAction?.tool).toBe('inbox_reply');
    expect(card.pendingAction?.yesLabel).toBe('Yes, send it');
    const at = card.pendingAction?.args[CARD_RAISED_AT];
    expect(typeof at).toBe('string');
    expect(Number.isNaN(new Date(at as string).getTime())).toBe(false);

    await gated.handler(card.pendingAction!.args, ctx({ approved: true }));
    expect(tool.handler).toHaveBeenCalledWith(
      { text: 'hi', [CARD_RAISED_AT]: at, confirmed: true },
      expect.anything(),
    );
  });

  it("stores the tool's pin next to the card time, and drops both from an unreleased call", async () => {
    const tool = fakeTool('inbox_reply', {
      ...r2(async () => ({
        summary: 'Send?',
        yesLabel: 'Yes',
        pin: { seen: 'v1' },
      })),
      pinKeys: ['seen'],
    });
    const [gated] = gateTools([tool], deps());
    const card = (await gated.handler(
      { text: 'hi', seen: 'model', [CARD_RAISED_AT]: '2000-01-01' },
      ctx(),
    )) as ConfirmCard;

    expect(card.pendingAction?.args).toEqual({
      text: 'hi',
      seen: 'v1',
      [CARD_RAISED_AT]: expect.any(String),
    });
    expect(card.pendingAction?.args[CARD_RAISED_AT]).not.toBe('2000-01-01');
  });

  it('drops a card time the model passed itself', async () => {
    const tool = fakeTool(
      'inbox_reply',
      r2(async () => ({ summary: 'Send?', yesLabel: 'Yes' })),
    );
    const [gated] = gateTools([tool], deps({ confirmBeforeSend: false }));
    await gated.handler({ text: 'hi', [CARD_RAISED_AT]: '2000-01-01' }, ctx());
    expect(tool.handler).toHaveBeenCalledWith(
      { text: 'hi', confirmed: true },
      expect.anything(),
    );
  });
});
