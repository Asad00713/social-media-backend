import { BadRequestException } from '@nestjs/common';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DbType } from '../../drizzle/db';
import {
  DiscordService,
  readInboxChannelIds,
  GUILD_MEMBER_CACHE_MAX,
  GUILD_MEMBER_TTL_MS,
  GUILD_NON_MEMBER_TTL_MS,
} from './discord.service';

describe('DiscordService', () => {
  const svc = new DiscordService();

  it('builds a CDN avatar url from a user hash', () => {
    const url = svc.avatarUrl('123', 'abcd');
    expect(url).toBe('https://cdn.discordapp.com/avatars/123/abcd.png');
  });

  it('returns null avatar url when hash is null', () => {
    expect(svc.avatarUrl('123', null)).toBeNull();
  });
});

describe('DiscordService.isGuildMember', () => {
  const withRest = () => {
    const svc = new DiscordService();
    const get = jest.fn<Promise<unknown>, [string]>();
    (svc as unknown as { rest: unknown }).rest = { get };
    return { svc, get };
  };
  const notFound = () =>
    Object.assign(new Error('Unknown Member'), { status: 404, code: 10007 });

  it('is true when Discord returns the member', async () => {
    const { svc, get } = withRest();
    get.mockResolvedValueOnce({ user: { id: 'u1' } });
    await expect(svc.isGuildMember('g1', 'u1')).resolves.toBe(true);
    expect(get).toHaveBeenCalledWith('/guilds/g1/members/u1');
  });

  it('is false on a 404', async () => {
    const { svc, get } = withRest();
    get.mockRejectedValueOnce(notFound());
    await expect(svc.isGuildMember('g1', 'u1')).resolves.toBe(false);
  });

  it('caches a yes for 10 minutes', async () => {
    const { svc, get } = withRest();
    get.mockResolvedValue({ user: { id: 'u1' } });
    await svc.isGuildMember('g1', 'u1', 0);
    await svc.isGuildMember('g1', 'u1', GUILD_MEMBER_TTL_MS - 1);
    expect(get).toHaveBeenCalledTimes(1);
    await svc.isGuildMember('g1', 'u1', GUILD_MEMBER_TTL_MS);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('is false on a 403 (the bot is no longer in that server)', async () => {
    const { svc, get } = withRest();
    get.mockRejectedValueOnce(
      Object.assign(new Error('Missing Access'), { status: 403, code: 50001 }),
    );
    await expect(svc.isGuildMember('g1', 'u1')).resolves.toBe(false);
  });

  it('remembers a no for one minute only, so a user who just joined gets in', async () => {
    const { svc, get } = withRest();
    get.mockRejectedValue(notFound());
    await svc.isGuildMember('g1', 'u2', 0);
    await svc.isGuildMember('g1', 'u2', GUILD_NON_MEMBER_TTL_MS - 1);
    expect(get).toHaveBeenCalledTimes(1);
    await svc.isGuildMember('g1', 'u2', GUILD_NON_MEMBER_TTL_MS);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('rethrows a non-404 error and caches nothing', async () => {
    const { svc, get } = withRest();
    get
      .mockRejectedValueOnce(Object.assign(new Error('rate'), { status: 429 }))
      .mockResolvedValueOnce({ user: { id: 'u1' } });
    await expect(svc.isGuildMember('g1', 'u1', 0)).rejects.toThrow('rate');
    await expect(svc.isGuildMember('g1', 'u1', 1)).resolves.toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('evicts the oldest entry past the cap', async () => {
    const { svc, get } = withRest();
    get.mockResolvedValue({});
    for (let i = 0; i <= GUILD_MEMBER_CACHE_MAX; i++) {
      await svc.isGuildMember('g1', `u${i}`, 0);
    }
    get.mockClear();
    await svc.isGuildMember('g1', `u${GUILD_MEMBER_CACHE_MAX}`, 1);
    expect(get).not.toHaveBeenCalled();
    await svc.isGuildMember('g1', 'u0', 1);
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('readInboxChannelIds', () => {
  it.each([
    ['missing metadata', null, []],
    ['no key', { guildIconUrl: 'x' }, []],
    ['a string', { inboxChannelIds: 'c1' }, []],
    ['an array holding a number', { inboxChannelIds: ['c1', 2] }, []],
    ['saved ids', { inboxChannelIds: ['c1', 'c2'] }, ['c1', 'c2']],
  ])('%s', (_what, metadata, expected) => {
    expect(readInboxChannelIds(metadata)).toEqual(expected);
  });
});

describe('DiscordService.saveInboxChannels', () => {
  const build = () => {
    const sets: Record<string, unknown>[] = [];
    const where = jest.fn().mockResolvedValue(undefined);
    const db = {
      update: jest.fn(() => ({
        set: (set: Record<string, unknown>) => {
          sets.push(set);
          return { where };
        },
      })),
    };
    const svc = new DiscordService(db as unknown as DbType);
    const get = jest.fn().mockResolvedValue([
      { id: 'c-general', name: 'general', type: 0 },
      { id: 'c-news', name: 'news', type: 5 },
      { id: 'c-voice', name: 'Lounge', type: 2 },
    ]);
    (svc as unknown as { rest: unknown }).rest = { get };
    return { svc, db, sets, where, get };
  };

  it('saves the text channels of the server, without duplicates', async () => {
    const { svc, sets, where, get } = build();
    await expect(
      svc.saveInboxChannels(7, 'g1', ['c-news', 'c-general', 'c-news']),
    ).resolves.toEqual(['c-news', 'c-general']);
    expect(get).toHaveBeenCalledWith('/guilds/g1/channels');
    expect(sets).toHaveLength(1);
    expect(where).toHaveBeenCalledTimes(1);
    // Only the one key is set, inside the current metadata (jsonb_set).
    const { sql, params } = new PgDialect().sqlToQuery(sets[0].metadata as SQL);
    expect(sql).toContain('jsonb_set(');
    expect(sql).toContain("'{inboxChannelIds}'");
    expect(params).toEqual([JSON.stringify(['c-news', 'c-general'])]);
  });

  it.each([
    ['an id from another server', ['c-general', 'c-elsewhere']],
    ['a voice channel', ['c-voice']],
  ])('%s is a 400 and nothing is written', async (_what, ids) => {
    const { svc, db } = build();
    await expect(svc.saveInboxChannels(7, 'g1', ids)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(db.update).not.toHaveBeenCalled();
  });

  it('an empty list clears the choice without asking Discord', async () => {
    const { svc, sets, get } = build();
    await expect(svc.saveInboxChannels(7, 'g1', [])).resolves.toEqual([]);
    expect(get).not.toHaveBeenCalled();
    expect(sets).toHaveLength(1);
  });

  it('a Discord error is passed on and nothing is written', async () => {
    const { svc, db, get } = build();
    get.mockRejectedValueOnce(
      Object.assign(new Error('Missing Access'), { status: 403 }),
    );
    await expect(svc.saveInboxChannels(7, 'g1', ['c-general'])).rejects.toThrow(
      'Missing Access',
    );
    expect(db.update).not.toHaveBeenCalled();
  });
});
