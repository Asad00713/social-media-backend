// No real request may leave a test: undici's fetch is stubbed as well.
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

// Mastodon calls go through the SSRF guard; route them to the global stub.
jest.mock('../../common/net/public-fetch', () => ({
  ...jest.requireActual<typeof import('../../common/net/public-fetch')>(
    '../../common/net/public-fetch',
  ),
  fetchPublicMedia: (url: string) => global.fetch(url),
  fetchPublic: (url: string, init?: RequestInit) => global.fetch(url, init),
}));

const mockChatUpdate = jest.fn();
const MockWebClient = jest.fn<{ chat: { update: jest.Mock } }, [token: string]>(
  () => ({ chat: { update: mockChatUpdate } }),
);
jest.mock('@slack/web-api', () => ({
  WebClient: function (token: string) {
    return MockWebClient(token);
  },
}));

import { ConfigService } from '@nestjs/config';
import { WhatsAppService } from '../../channels/services/whatsapp.service';
import { whatsappGraphBase } from '../../channels/services/meta-graph';
import { TelegramService } from '../../channels/services/telegram.service';
import { FacebookService } from '../../channels/services/facebook.service';
import { InstagramService } from '../../channels/services/instagram.service';
import { DiscordService } from '../../channels/services/discord.service';
import { MastodonService } from '../../channels/services/mastodon.service';
import { SlackService } from '../../channels/services/slack.service';
import type { VoiceNoteService } from '../../media/voice-note.service';
import { WhatsAppDmAdapter } from './whatsapp-dm.adapter';
import { TelegramDmAdapter } from './telegram-dm.adapter';
import { FacebookDmAdapter } from './facebook-dm.adapter';
import { InstagramDmAdapter } from './instagram-dm.adapter';
import { DiscordDmAdapter } from './discord-dm.adapter';
import { MastodonDmAdapter } from './mastodon-dm.adapter';
import { SlackDmAdapter } from './slack-dm.adapter';
import type { ResolvedChannel } from './inbox-adapter.interface';

const channel = (
  platform: ResolvedChannel['platform'],
  metadata: Record<string, any> = {},
): ResolvedChannel => ({
  id: 1,
  workspaceId: 'ws',
  platform,
  platformAccountId: '1010',
  accessToken: 'tok',
  metadata,
  username: null,
  accountName: 'My Biz',
  profilePictureUrl: null,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/** The URL and parsed JSON body of fetch call `i`. */
function call(spy: jest.SpyInstance, i = 0) {
  const [url, init] = spy.mock.calls[i] as [string, RequestInit | undefined];
  return {
    url: String(url),
    method: init?.method,
    body: (typeof init?.body === 'string'
      ? JSON.parse(init.body)
      : {}) as Record<string, unknown>,
  };
}

afterEach(() => jest.restoreAllMocks());

describe('WhatsApp reactions', () => {
  const adapter = () =>
    new WhatsAppDmAdapter(new WhatsAppService(), {} as VoiceNoteService);

  it('reacts with type "reaction" to the message, to the customer', async () => {
    const spy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ messages: [{ id: 'wamid.R' }] }));
    await adapter().reactToDm(
      channel('whatsapp', { phoneNumberId: '555' }),
      '555:923001234567',
      'wamid.TARGET',
      '👍',
    );
    const c = call(spy);
    expect(c.url).toBe(`${whatsappGraphBase()}/555/messages`);
    expect(c.method).toBe('POST');
    expect(c.body).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '923001234567',
      type: 'reaction',
      reaction: { message_id: 'wamid.TARGET', emoji: '👍' },
    });
  });

  it('removes ours by sending an empty emoji', async () => {
    const spy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ messages: [{ id: 'wamid.R' }] }));
    await adapter().reactToDm(
      channel('whatsapp', { phoneNumberId: '555' }),
      '555:923001234567',
      'wamid.TARGET',
      null,
    );
    expect(call(spy).body.reaction).toEqual({
      message_id: 'wamid.TARGET',
      emoji: '',
    });
  });

  it('a Graph refusal throws, like a send', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        json({ error: { message: 'Bad', code: 131009 } }, 400),
      );
    await expect(
      adapter().reactToDm(
        channel('whatsapp', { phoneNumberId: '555' }),
        '555:923001234567',
        'wamid.TARGET',
        '👍',
      ),
    ).rejects.toThrow();
  });

  it('offers no edit', () => {
    expect((adapter() as { editDm?: unknown }).editDm).toBeUndefined();
  });
});

describe('Telegram reactions and edit', () => {
  const tg = new TelegramService({ get: () => '' } as unknown as ConfigService);
  const adapter = () => new TelegramDmAdapter(tg, {} as VoiceNoteService);
  const ok = (result: unknown = true) => json({ ok: true, result });

  it('setMessageReaction sends one emoji reaction', async () => {
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue(ok());
    await adapter().reactToDm(channel('telegram'), '777', '42', '👍');
    const c = call(spy);
    expect(c.url).toBe('https://api.telegram.org/bottok/setMessageReaction');
    expect(c.body).toEqual({
      chat_id: '777',
      message_id: 42,
      reaction: [{ type: 'emoji', emoji: '👍' }],
    });
  });

  it('removal sends an empty reaction list', async () => {
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue(ok());
    await adapter().reactToDm(channel('telegram'), '777', '42', null);
    expect(call(spy).body).toEqual({
      chat_id: '777',
      message_id: 42,
      reaction: [],
    });
  });

  it('editMessageText replaces the text', async () => {
    const spy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(ok({ message_id: 42, date: 1 }));
    await adapter().editDm(channel('telegram'), '777', '42', 'fixed');
    const c = call(spy);
    expect(c.url).toBe('https://api.telegram.org/bottok/editMessageText');
    expect(c.body).toEqual({ chat_id: '777', message_id: 42, text: 'fixed' });
  });

  it('a non-numeric message id is refused before any call', async () => {
    const spy = jest.spyOn(global, 'fetch');
    await expect(
      adapter().reactToDm(channel('telegram'), '777', 'abc', '👍'),
    ).rejects.toThrow();
    await expect(
      adapter().editDm(channel('telegram'), '777', 'abc', 'x'),
    ).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });

  it('a Bot API refusal throws', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        json({ ok: false, description: 'REACTION_INVALID' }, 400),
      );
    await expect(
      adapter().reactToDm(channel('telegram'), '777', '42', '🦄'),
    ).rejects.toThrow(/REACTION_INVALID/);
  });

  it('the webhook asks for message_reaction updates', async () => {
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue(ok());
    await tg.forToken('tok').setWebhook('https://x/webhooks/telegram/r', 's');
    expect(call(spy).body.allowed_updates).toEqual(
      expect.arrayContaining(['message', 'edited_message', 'message_reaction']),
    );
  });
});

describe('Messenger reactions', () => {
  const adapter = () => new FacebookDmAdapter(new FacebookService());

  it('react sends sender_action react with the emoji', async () => {
    const spy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ recipient_id: 'psid' }));
    await adapter().reactToDm(channel('facebook'), 'page:psid', 'm_1', '❤️');
    const c = call(spy);
    const url = new URL(c.url);
    expect(`${url.origin}${url.pathname}`).toBe(
      'https://graph.facebook.com/v18.0/me/messages',
    );
    expect(url.searchParams.get('access_token')).toBe('tok');
    expect(c.method).toBe('POST');
    expect(c.body).toEqual({
      recipient: { id: 'psid' },
      sender_action: 'react',
      payload: { message_id: 'm_1', reaction: '❤️' },
    });
  });

  it('removal sends unreact with the message id only', async () => {
    const spy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ recipient_id: 'psid' }));
    await adapter().reactToDm(channel('facebook'), 'page:psid', 'm_1', null);
    expect(call(spy).body).toEqual({
      recipient: { id: 'psid' },
      sender_action: 'unreact',
      payload: { message_id: 'm_1' },
    });
  });

  it('a refusal throws', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ error: { message: 'nope' } }, 400));
    await expect(
      adapter().reactToDm(channel('facebook'), 'page:psid', 'm_1', '❤️'),
    ).rejects.toThrow(/400/);
  });

  it('offers no edit', () => {
    expect((adapter() as { editDm?: unknown }).editDm).toBeUndefined();
  });
});

describe('Instagram reactions', () => {
  const adapter = () => new InstagramDmAdapter(new InstagramService());

  it('react posts to /<IG_ID>/messages on graph.instagram.com', async () => {
    const spy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ recipient_id: 'igsid' }));
    await adapter().reactToDm(
      channel('instagram'),
      '1010:igsid',
      'aWdfZA',
      '😂',
    );
    const c = call(spy);
    const url = new URL(c.url);
    expect(`${url.origin}${url.pathname}`).toBe(
      'https://graph.instagram.com/1010/messages',
    );
    expect(url.searchParams.get('access_token')).toBe('tok');
    expect(c.body).toEqual({
      recipient: { id: 'igsid' },
      sender_action: 'react',
      payload: { message_id: 'aWdfZA', reaction: '😂' },
    });
  });

  it('removal sends unreact with the message id only', async () => {
    const spy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ recipient_id: 'igsid' }));
    await adapter().reactToDm(
      channel('instagram'),
      '1010:igsid',
      'aWdfZA',
      null,
    );
    expect(call(spy).body).toEqual({
      recipient: { id: 'igsid' },
      sender_action: 'unreact',
      payload: { message_id: 'aWdfZA' },
    });
  });

  it('offers no edit', () => {
    expect((adapter() as { editDm?: unknown }).editDm).toBeUndefined();
  });
});

describe('Discord reactions and edit', () => {
  const withRest = () => {
    const svc = new DiscordService();
    const rest = {
      put: jest.fn<Promise<unknown>, [string]>().mockResolvedValue(undefined),
      delete: jest
        .fn<Promise<unknown>, [string]>()
        .mockResolvedValue(undefined),
      patch: jest.fn().mockResolvedValue({ id: 'm1' }),
    };
    (svc as unknown as { rest: unknown }).rest = rest;
    return { adapter: new DiscordDmAdapter(svc), rest };
  };

  it('react PUTs our reaction with the emoji URL-encoded', async () => {
    const { adapter, rest } = withRest();
    await adapter.reactToDm(channel('discord'), 'c1', 'm1', '👍');
    expect(rest.put).toHaveBeenCalledWith(
      `/channels/c1/messages/m1/reactions/${encodeURIComponent('👍')}/@me`,
    );
    expect(rest.put.mock.calls[0][0]).toBe(
      '/channels/c1/messages/m1/reactions/%F0%9F%91%8D/@me',
    );
    expect(rest.delete).not.toHaveBeenCalled();
  });

  it('removal DELETEs our previous emoji', async () => {
    const { adapter, rest } = withRest();
    await adapter.reactToDm(channel('discord'), 'c1', 'm1', null, '❤️');
    expect(rest.delete).toHaveBeenCalledWith(
      `/channels/c1/messages/m1/reactions/${encodeURIComponent('❤️')}/@me`,
    );
    expect(rest.put).not.toHaveBeenCalled();
  });

  it('removal with no previous emoji calls nothing', async () => {
    const { adapter, rest } = withRest();
    await adapter.reactToDm(channel('discord'), 'c1', 'm1', null);
    expect(rest.delete).not.toHaveBeenCalled();
    expect(rest.put).not.toHaveBeenCalled();
  });

  it('a different emoji replaces ours: previous removed, new added', async () => {
    const { adapter, rest } = withRest();
    await adapter.reactToDm(channel('discord'), 'c1', 'm1', '😂', '👍');
    expect(rest.delete).toHaveBeenCalledWith(
      '/channels/c1/messages/m1/reactions/%F0%9F%91%8D/@me',
    );
    expect(rest.put).toHaveBeenCalledWith(
      `/channels/c1/messages/m1/reactions/${encodeURIComponent('😂')}/@me`,
    );
  });

  it('the same emoji again is only added', async () => {
    const { adapter, rest } = withRest();
    await adapter.reactToDm(channel('discord'), 'c1', 'm1', '👍', '👍');
    expect(rest.delete).not.toHaveBeenCalled();
    expect(rest.put).toHaveBeenCalledTimes(1);
  });

  it('a custom emoji goes as name:id, encoded once', async () => {
    const { adapter, rest } = withRest();
    await adapter.reactToDm(channel('discord'), 'c1', 'm1', '<:party:123>');
    expect(rest.put).toHaveBeenCalledWith(
      `/channels/c1/messages/m1/reactions/${encodeURIComponent('party:123')}/@me`,
    );
  });

  it('a Unicode emoji is never encoded twice', async () => {
    const { adapter, rest } = withRest();
    await adapter.reactToDm(channel('discord'), 'c1', 'm1', '❤️');
    const path = rest.put.mock.calls[0][0];
    expect(path).not.toContain('%25');
    expect(decodeURIComponent(path)).toBe(
      '/channels/c1/messages/m1/reactions/❤️/@me',
    );
  });

  it('edit PATCHes the message content', async () => {
    const { adapter, rest } = withRest();
    await adapter.editDm(channel('discord'), 'c1', 'm1', 'fixed');
    expect(rest.patch).toHaveBeenCalledWith('/channels/c1/messages/m1', {
      body: { content: 'fixed' },
    });
  });
});

describe('Mastodon edit', () => {
  const service = () =>
    new MastodonService({ get: jest.fn() } as unknown as ConfigService);
  const ch = channel('mastodon', { instance: 'mastodon.example' });

  const routed = (status: Record<string, unknown>) =>
    jest
      .spyOn(global, 'fetch')
      .mockImplementation((input, init?: RequestInit) =>
        Promise.resolve(
          init?.method === 'PUT' ? json({ id: '9' }) : json(status),
        ),
      );

  it('PUTs the new text behind the mentions the status had; visibility is not touched', async () => {
    const spy = routed({
      id: '9',
      visibility: 'direct',
      spoiler_text: '',
      mentions: [{ acct: 'bob@other.social', username: 'bob' }],
    });
    await new MastodonDmAdapter(service()).editDm(ch, 'm:conv', '9', 'fixed');
    const get = call(spy, 0);
    expect(get.url).toBe('https://mastodon.example/api/v1/statuses/9');
    const put = call(spy, 1);
    expect(put.url).toBe('https://mastodon.example/api/v1/statuses/9');
    expect(put.method).toBe('PUT');
    expect(put.body).toEqual({ status: '@bob@other.social fixed' });
    expect(put.body).not.toHaveProperty('visibility');
  });

  it('keeps every recipient, and the content warning', async () => {
    const spy = routed({
      id: '9',
      visibility: 'direct',
      spoiler_text: 'cw',
      mentions: [{ acct: 'bob@other.social' }, { acct: 'amy' }],
    });
    await new MastodonDmAdapter(service()).editDm(ch, 'm:conv', '9', 'hi');
    expect(call(spy, 1).body).toEqual({
      status: '@bob@other.social @amy hi',
      spoiler_text: 'cw',
    });
  });

  it('a mention already in the new text is not repeated', async () => {
    const spy = routed({
      id: '9',
      visibility: 'direct',
      mentions: [{ acct: 'bob@other.social' }],
    });
    await new MastodonDmAdapter(service()).editDm(
      ch,
      'm:conv',
      '9',
      '@bob@other.social see you',
    );
    expect(call(spy, 1).body.status).toBe('@bob@other.social see you');
  });

  it('a refused edit throws', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockImplementation((input, init?: RequestInit) =>
        Promise.resolve(
          init?.method === 'PUT'
            ? json({ error: 'nope' }, 422)
            : json({ id: '9', visibility: 'direct', mentions: [] }),
        ),
      );
    await expect(
      new MastodonDmAdapter(service()).editDm(ch, 'm:conv', '9', 'x'),
    ).rejects.toThrow(/edit/i);
  });

  it('offers no reactions', () => {
    expect(
      (new MastodonDmAdapter(service()) as { reactToDm?: unknown }).reactToDm,
    ).toBeUndefined();
  });
});

describe('Slack edit', () => {
  it('chat.update replaces the text of our message', async () => {
    const slack = new SlackService();
    const update = jest
      .spyOn(slack, 'updateMessage')
      .mockResolvedValue(undefined);
    await new SlackDmAdapter(slack).editDm(
      channel('slack'),
      'C1',
      '1700000000.000100',
      'fixed',
    );
    expect(update).toHaveBeenCalledWith(
      'tok',
      'C1',
      '1700000000.000100',
      'fixed',
    );
  });

  it('SlackService.updateMessage calls chat.update with channel, ts and text', async () => {
    mockChatUpdate.mockResolvedValue({ ok: true });
    await new SlackService().updateMessage('tok', 'C1', '1.2', 'fixed');
    expect(MockWebClient).toHaveBeenCalledWith('tok');
    expect(mockChatUpdate).toHaveBeenCalledWith({
      channel: 'C1',
      ts: '1.2',
      text: 'fixed',
    });
  });

  it('a Slack refusal throws with its error name', async () => {
    mockChatUpdate.mockResolvedValue({
      ok: false,
      error: 'cant_update_message',
    });
    await expect(
      new SlackService().updateMessage('tok', 'C1', '1.2', 'fixed'),
    ).rejects.toThrow(/cant_update_message/);
  });

  it('an uploaded file cannot be edited', async () => {
    const slack = new SlackService();
    const update = jest.spyOn(slack, 'updateMessage');
    await expect(
      new SlackDmAdapter(slack).editDm(
        channel('slack'),
        'C1',
        'slack-file:F1',
        'x',
      ),
    ).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
  });

  it('offers no reactions', () => {
    expect(
      (new SlackDmAdapter(new SlackService()) as { reactToDm?: unknown })
        .reactToDm,
    ).toBeUndefined();
  });
});
