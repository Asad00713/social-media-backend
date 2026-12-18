import { inboxChannelIdsOf, keepsGuildMessage } from './discord-inbox-filter';

describe('keepsGuildMessage', () => {
  const chosen = { metadata: { inboxChannelIds: ['general', 'support'] } };
  const msg = (over: Record<string, unknown> = {}) => ({
    channel_id: 'random',
    parent_channel_id: null,
    mentions_bot: false,
    ...over,
  });

  it('keeps a message in a chosen channel', () => {
    expect(
      keepsGuildMessage(chosen, msg({ channel_id: 'general' }), 'create'),
    ).toBe(true);
  });

  it('keeps a thread message whose parent channel is chosen', () => {
    expect(
      keepsGuildMessage(
        chosen,
        msg({ channel_id: 'thread-1', parent_channel_id: 'support' }),
        'create',
      ),
    ).toBe(true);
  });

  it('drops a thread message whose parent channel is not chosen', () => {
    expect(
      keepsGuildMessage(
        chosen,
        msg({ channel_id: 'thread-1', parent_channel_id: 'random' }),
        'create',
      ),
    ).toBe(false);
  });

  it('drops a message in an unchosen channel without a mention', () => {
    expect(keepsGuildMessage(chosen, msg(), 'create')).toBe(false);
  });

  it('applies the same rule to an edit', () => {
    expect(keepsGuildMessage(chosen, msg(), 'update')).toBe(false);
    expect(
      keepsGuildMessage(chosen, msg({ channel_id: 'general' }), 'update'),
    ).toBe(true);
  });

  it('keeps a message in an unchosen channel that mentions the bot', () => {
    expect(
      keepsGuildMessage(chosen, msg({ mentions_bot: true }), 'create'),
    ).toBe(true);
  });

  it('keeps an old-shape job with no mentions_bot field (the old gateway sent only mentions)', () => {
    expect(
      keepsGuildMessage({ metadata: {} }, { channel_id: 'random' }, 'create'),
    ).toBe(true);
  });

  it('always keeps /ask and deletes', () => {
    expect(keepsGuildMessage({ metadata: null }, msg(), 'ask')).toBe(true);
    expect(keepsGuildMessage({ metadata: null }, msg(), 'delete')).toBe(true);
  });

  it.each([
    ['null metadata', null],
    ['no inboxChannelIds', {}],
    ['a string', { inboxChannelIds: 'random' }],
    ['an object', { inboxChannelIds: { random: true } }],
    ['numbers', { inboxChannelIds: [1, 2] }],
  ])('with %s only mentions pass', (_label, metadata) => {
    const row = { metadata: metadata as Record<string, unknown> | null };
    expect(keepsGuildMessage(row, msg(), 'create')).toBe(false);
    expect(keepsGuildMessage(row, msg({ mentions_bot: true }), 'create')).toBe(
      true,
    );
  });
});

describe('inboxChannelIdsOf', () => {
  it('keeps only the string ids', () => {
    expect(inboxChannelIdsOf({ inboxChannelIds: ['a', 2, null, 'b'] })).toEqual(
      ['a', 'b'],
    );
  });

  it('is empty for missing metadata', () => {
    expect(inboxChannelIdsOf(null)).toEqual([]);
    expect(inboxChannelIdsOf(undefined)).toEqual([]);
  });
});
