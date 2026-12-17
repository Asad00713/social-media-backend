import { Logger } from '@nestjs/common';
import { Events } from 'discord.js';
import { DiscordGatewayService } from './discord-gateway.service';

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
