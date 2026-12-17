import {
  DiscordService,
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
