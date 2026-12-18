import {
  discordChannelTitle,
  discordGuildMetaOf,
  discordServerName,
  latestDiscordGuildMeta,
} from './discord-title';

describe('discordChannelTitle', () => {
  it.each([
    ['general', 'Acme', 'Acme Bot', '#general · Acme'],
    ['general', null, 'Acme Bot', '#general · Acme Bot'],
    ['general', null, null, '#general'],
    [null, 'Acme', 'Acme Bot', 'Acme'],
    [null, null, 'Acme Bot', 'Acme Bot'],
    [null, null, null, null],
    ['   ', '  ', '', null],
    ['#general', 'Acme', null, '#general · Acme'],
    ['  general ', ' Acme ', null, '#general · Acme'],
  ] as const)(
    'channel %p, guild %p, account %p -> %p',
    (channelName, guildName, accountName, expected) => {
      expect(discordChannelTitle({ channelName, guildName, accountName })).toBe(
        expected,
      );
    },
  );
});

describe('discordServerName', () => {
  it('prefers the guild name and falls back to the account name', () => {
    expect(discordServerName({ guildName: 'Acme', accountName: 'Bot' })).toBe(
      'Acme',
    );
    expect(discordServerName({ guildName: null, accountName: 'Bot' })).toBe(
      'Bot',
    );
    expect(discordServerName({ guildName: ' ', accountName: null })).toBe(null);
  });
});

describe('discordGuildMetaOf', () => {
  it('is null for a DM, an old item or a garbage guildId', () => {
    expect(discordGuildMetaOf(null)).toBeNull();
    expect(discordGuildMetaOf({})).toBeNull();
    expect(discordGuildMetaOf({ guildId: null })).toBeNull();
    expect(discordGuildMetaOf({ guildId: '' })).toBeNull();
    expect(discordGuildMetaOf({ guildId: { id: 'g1' } })).toBeNull();
  });

  it('reads the guild id and the names, dropping non-strings', () => {
    expect(
      discordGuildMetaOf({
        guildId: 'g1',
        channelName: 'general',
        guildName: 7,
      }),
    ).toEqual({ guildId: 'g1', channelName: 'general', guildName: null });
  });

  it('is null for a /ask question: it lives in the asker DM, not a channel', () => {
    expect(
      discordGuildMetaOf({ guildId: 'g1', source: 'slash:ask' }),
    ).toBeNull();
    expect(
      latestDiscordGuildMeta([
        { metadata: { guildId: 'g1', source: 'slash:ask' } },
        { metadata: { guildId: null, channelName: null, guildName: null } },
      ]),
    ).toBeNull();
  });
});

describe('latestDiscordGuildMeta', () => {
  it('takes the latest guild item that carries a name', () => {
    expect(
      latestDiscordGuildMeta([
        { metadata: { guildId: 'g1', channelName: 'old', guildName: 'Acme' } },
        { metadata: { guildId: 'g1', channelName: 'new', guildName: 'Acme' } },
        { metadata: { guildId: 'g1' } },
        { metadata: {} },
      ]),
    ).toEqual({ guildId: 'g1', channelName: 'new', guildName: 'Acme' });
  });

  it('falls back to the latest guild item when none carries a name', () => {
    expect(
      latestDiscordGuildMeta([
        { metadata: { guildId: 'g1' } },
        { metadata: null },
      ]),
    ).toEqual({ guildId: 'g1', channelName: null, guildName: null });
  });

  it('is null when no item has a guild id (a DM)', () => {
    expect(
      latestDiscordGuildMeta([{ metadata: {} }, { metadata: null }]),
    ).toBeNull();
  });
});
