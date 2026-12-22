import { Logger } from '@nestjs/common';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import {
  DiscordGatewayService,
  toRawReaction,
} from './discord-gateway.service';

/** The fake discord.js Client of the latest test: records listeners. */
const fakeClient = {
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  login: jest.fn<Promise<string>, [string | undefined]>(),
  destroy: jest.fn<Promise<void>, []>(() => Promise.resolve()),
};

jest.mock('discord.js', () => {
  const actual = jest.requireActual<typeof import('discord.js')>('discord.js');
  return {
    ...actual,
    Client: jest.fn().mockImplementation(() => ({
      on: (event: string, fn: (...a: unknown[]) => unknown) =>
        fakeClient.handlers.set(event, fn),
      once: (event: string, fn: (...a: unknown[]) => unknown) =>
        fakeClient.handlers.set(event, fn),
      login: fakeClient.login,
      destroy: fakeClient.destroy,
    })),
  };
});

describe('DiscordGatewayService.shouldIngest', () => {
  // The queue dep is unused by shouldIngest (pure logic), so null is fine here.
  const svc = new DiscordGatewayService(null as any);
  const BOT = 'bot-1';

  it('ingests a DM to the bot (no guild)', () => {
    expect(
      svc.shouldIngest(
        { guild_id: undefined, author: { id: 'u1', bot: false }, mentions: [] },
        BOT,
      ),
    ).toBe(true);
  });

  it('ingests a guild message that @mentions the bot', () => {
    expect(
      svc.shouldIngest(
        {
          guild_id: 'g1',
          author: { id: 'u1', bot: false },
          mentions: [{ id: BOT }],
        },
        BOT,
      ),
    ).toBe(true);
  });

  it('skips a guild message that does not mention the bot', () => {
    expect(
      svc.shouldIngest(
        { guild_id: 'g1', author: { id: 'u1', bot: false }, mentions: [] },
        BOT,
      ),
    ).toBe(false);
  });

  it('skips messages authored by the bot itself', () => {
    expect(
      svc.shouldIngest(
        { guild_id: undefined, author: { id: BOT, bot: true }, mentions: [] },
        BOT,
      ),
    ).toBe(false);
  });
});

describe('DiscordGatewayService.toRaw', () => {
  const svc = new DiscordGatewayService(null as any);
  const BOT = 'bot-1';

  /** A discord.js Message as far as toRaw reads it. */
  const fakeMessage = (over: Record<string, unknown> = {}) => ({
    id: 'm1',
    channelId: 'c1',
    guildId: 'g1',
    author: { id: 'u1', bot: false, username: 'asad', globalName: 'Asad' },
    content: `<@${BOT}> hi`,
    cleanContent: '@Schedura hi',
    channel: { name: 'general', isThread: () => false },
    guild: { name: 'Acme' },
    mentions: { users: new Map([[BOT, { id: BOT }]]) },
    attachments: new Map(),
    createdAt: new Date('2026-12-18T10:00:00.000Z'),
    editedTimestamp: null,
    ...over,
  });

  it('forwards the readable text, the channel and server names', () => {
    const raw = svc.toRaw(fakeMessage(), BOT);
    expect(raw).toMatchObject({
      content: `<@${BOT}> hi`,
      clean_content: '@Schedura hi',
      channel_name: 'general',
      guild_name: 'Acme',
      parent_channel_id: null,
      edited_timestamp: null,
    });
  });

  it('forwards each attachment with its name and size', () => {
    const raw = svc.toRaw(
      fakeMessage({
        attachments: new Map([
          [
            'a1',
            {
              id: 'a1',
              url: 'https://cdn.discordapp.com/a1.pdf',
              name: 'menu.pdf',
              contentType: 'application/pdf',
              size: 2048,
            },
          ],
        ]),
      }),
      BOT,
    );
    expect(raw.attachments).toEqual([
      {
        id: 'a1',
        url: 'https://cdn.discordapp.com/a1.pdf',
        filename: 'menu.pdf',
        content_type: 'application/pdf',
        size: 2048,
      },
    ]);
  });

  it("gives a thread message its parent channel's id", () => {
    const raw = svc.toRaw(
      fakeMessage({
        channelId: 't1',
        channel: { name: 'help me', isThread: () => true, parentId: 'p1' },
      }),
      BOT,
    );
    expect(raw.channel_id).toBe('t1');
    expect(raw.channel_name).toBe('help me');
    expect(raw.parent_channel_id).toBe('p1');
  });

  it('sets mentions_bot only when the mentions hold the bot', () => {
    expect(svc.toRaw(fakeMessage(), BOT).mentions_bot).toBe(true);
    expect(
      svc.toRaw(
        fakeMessage({ mentions: { users: new Map([['u2', { id: 'u2' }]]) } }),
        BOT,
      ).mentions_bot,
    ).toBe(false);
    expect(
      svc.toRaw(fakeMessage({ mentions: undefined }), BOT).mentions_bot,
    ).toBe(false);
  });

  it('never counts a mention before the bot id is known', () => {
    expect(svc.toRaw(fakeMessage(), '').mentions_bot).toBe(false);
  });

  it('falls back to the raw content when cleanContent throws', () => {
    const m = fakeMessage();
    Object.defineProperty(m, 'cleanContent', {
      get() {
        throw new TypeError(
          "Cannot read properties of null (reading 'displayName')",
        );
      },
    });
    expect(svc.toRaw(m, BOT).clean_content).toBe(`<@${BOT}> hi`);
  });

  it('a DM has no channel, server or parent names', () => {
    const raw = svc.toRaw(
      fakeMessage({
        guildId: null,
        guild: null,
        channel: { isThread: () => false },
        cleanContent: 'hi',
        content: 'hi',
        mentions: { users: new Map() },
      }),
      BOT,
    );
    expect(raw).toMatchObject({
      guild_id: undefined,
      channel_name: null,
      guild_name: null,
      parent_channel_id: null,
      mentions_bot: false,
      clean_content: 'hi',
    });
  });

  it('forwards when the text was edited', () => {
    const at = Date.parse('2026-12-18T11:00:00.000Z');
    expect(
      svc.toRaw(fakeMessage({ editedTimestamp: at }), BOT).edited_timestamp,
    ).toBe('2026-12-18T11:00:00.000Z');
  });
});

describe('DiscordGatewayService forward', () => {
  const BOT = 'bot-1';

  const setup = (ingestAll: boolean) => {
    const queue = { add: jest.fn(() => Promise.resolve()) };
    const svc = new DiscordGatewayService(queue as any);
    Object.assign(svc as any, {
      botUserId: BOT,
      ingestChannelMessages: ingestAll,
    });
    return { svc, queue };
  };
  /** `forward` is private: the listener the client would call. */
  const forwardOf = (svc: DiscordGatewayService) => {
    const s = svc as unknown as {
      forward: (type: 'create' | 'update', m: object) => Promise<void>;
    };
    return (type: 'create' | 'update', m: object) => s.forward(type, m);
  };
  const plain = {
    id: 'm2',
    channelId: 'c1',
    guildId: 'g1',
    author: { id: 'u1', bot: false, username: 'asad' },
    content: 'no mention here',
    cleanContent: 'no mention here',
    channel: { name: 'general', isThread: () => false },
    guild: { name: 'Acme' },
    mentions: { users: new Map() },
    attachments: new Map(),
    createdAt: new Date('2026-12-18T10:00:00.000Z'),
  };

  it('with the flag on, forwards a guild message without a mention', async () => {
    const { svc, queue } = setup(true);
    await forwardOf(svc)('create', plain);
    expect(queue.add).toHaveBeenCalledWith(
      'create',
      {
        type: 'create',
        message: expect.objectContaining({
          id: 'm2',
          clean_content: 'no mention here',
          channel_name: 'general',
          guild_name: 'Acme',
          mentions_bot: false,
        }) as unknown,
      },
      expect.anything(),
    );
  });

  it('with the flag off, a guild message without a mention stays out', async () => {
    const { svc, queue } = setup(false);
    await forwardOf(svc)('create', plain);
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('DiscordGatewayService.onModuleInit', () => {
  const env = process.env.DISCORD_GATEWAY_ENABLED;

  beforeEach(() => {
    process.env.DISCORD_GATEWAY_ENABLED = 'true';
    fakeClient.handlers.clear();
    fakeClient.login.mockReset();
    fakeClient.destroy.mockClear();
  });

  afterEach(() => {
    if (env === undefined) delete process.env.DISCORD_GATEWAY_ENABLED;
    else process.env.DISCORD_GATEWAY_ENABLED = env;
    jest.restoreAllMocks();
  });

  it('a failed login does not throw out of onModuleInit', async () => {
    fakeClient.login.mockRejectedValueOnce(
      new Error('An invalid token was provided.'),
    );
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const svc = new DiscordGatewayService(null as any);

    await expect(svc.onModuleInit()).resolves.toBeUndefined();
    expect(error.mock.calls.map((c) => String(c[0]))).toContainEqual(
      expect.stringContaining(
        'Discord gateway login failed: An invalid token was provided.',
      ),
    );
    expect(fakeClient.destroy).toHaveBeenCalledTimes(1);
  });

  it('logs shard lifecycle events', async () => {
    fakeClient.login.mockResolvedValueOnce('token');
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const svc = new DiscordGatewayService(null as any);
    await svc.onModuleInit();

    for (const e of [
      Events.ShardDisconnect,
      Events.ShardReconnecting,
      Events.ShardResume,
      Events.ShardError,
      Events.Error,
    ]) {
      expect(fakeClient.handlers.has(e)).toBe(true);
    }
    fakeClient.handlers.get(Events.ShardDisconnect)!({ code: 4014 }, 0);
    expect(warn.mock.calls.map((c) => String(c[0]))).toContainEqual(
      expect.stringContaining(
        'Discord gateway shard 0 disconnected (code 4014)',
      ),
    );
  });
});

describe('Discord reactions', () => {
  const BOT = 'bot-1';
  const packet = (t: string, d: Record<string, unknown> = {}) => ({
    t,
    d: {
      user_id: 'u1',
      channel_id: 'c1',
      message_id: 'm1',
      guild_id: 'g1',
      emoji: { id: null, name: '👍' },
      ...d,
    },
  });

  it('reads an add and a remove', () => {
    expect(toRawReaction(packet('MESSAGE_REACTION_ADD'), BOT)).toEqual({
      id: 'm1',
      channel_id: 'c1',
      guild_id: 'g1',
      user_id: 'u1',
      is_self: false,
      emoji: '👍',
      action: 'add',
    });
    expect(
      toRawReaction(
        packet('MESSAGE_REACTION_REMOVE', { guild_id: undefined }),
        BOT,
      ),
    ).toEqual({
      id: 'm1',
      channel_id: 'c1',
      user_id: 'u1',
      is_self: false,
      emoji: '👍',
      action: 'remove',
    });
  });

  it("marks our bot's own reaction", () => {
    expect(
      toRawReaction(packet('MESSAGE_REACTION_ADD', { user_id: BOT }), BOT)
        ?.is_self,
    ).toBe(true);
    // Before ClientReady the bot id is unknown: never "self".
    expect(
      toRawReaction(packet('MESSAGE_REACTION_ADD', { user_id: '' }), '')
        ?.is_self ?? false,
    ).toBe(false);
  });

  it('skips custom emoji, other events and junk', () => {
    for (const p of [
      packet('MESSAGE_REACTION_ADD', { emoji: { id: '123', name: 'party' } }),
      packet('MESSAGE_REACTION_ADD', { emoji: { id: null, name: '' } }),
      packet('MESSAGE_REACTION_ADD', { emoji: null }),
      packet('MESSAGE_REACTION_ADD', { message_id: 5 }),
      packet('MESSAGE_REACTION_REMOVE_ALL'),
      packet('MESSAGE_CREATE'),
      { t: 'MESSAGE_REACTION_ADD', d: null },
      null,
      'x',
    ]) {
      expect(toRawReaction(p, BOT)).toBeNull();
    }
  });

  it('forwards a reaction to the ingest queue, and nothing else', async () => {
    const queue = { add: jest.fn(() => Promise.resolve()) };
    const svc = new DiscordGatewayService(queue as any);
    await svc.forwardReaction(packet('MESSAGE_REACTION_ADD'));
    await svc.forwardReaction({ t: 'TYPING_START', d: {} });
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(
      'reaction',
      {
        type: 'reaction',
        message: expect.objectContaining({
          id: 'm1',
          action: 'add',
        }) as unknown,
      },
      { removeOnComplete: true, removeOnFail: 50 },
    );
  });

  it('asks for the two reaction intents and listens to raw dispatches', async () => {
    const env = process.env.DISCORD_GATEWAY_ENABLED;
    process.env.DISCORD_GATEWAY_ENABLED = 'true';
    fakeClient.handlers.clear();
    fakeClient.login.mockReset().mockResolvedValueOnce('token');
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    try {
      const svc = new DiscordGatewayService(null as any);
      await svc.onModuleInit();
      const calls = (Client as unknown as jest.Mock).mock.calls as unknown[][];
      const opts = calls[calls.length - 1][0] as {
        intents: number[];
      };
      expect(opts.intents).toEqual(
        expect.arrayContaining([
          GatewayIntentBits.GuildMessageReactions,
          GatewayIntentBits.DirectMessageReactions,
        ]),
      );
      // Still no privileged intent unless asked for.
      expect(opts.intents).not.toContain(GatewayIntentBits.MessageContent);
      expect(fakeClient.handlers.has(Events.Raw)).toBe(true);
    } finally {
      if (env === undefined) delete process.env.DISCORD_GATEWAY_ENABLED;
      else process.env.DISCORD_GATEWAY_ENABLED = env;
      jest.restoreAllMocks();
    }
  });
});
