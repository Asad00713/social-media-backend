// Each reply-capable adapter puts its platform's reply field on the FIRST
// message it sends, and only there. Without a reply target the calls stay
// exactly as before (the existing adapter specs pin that).
import { fetchPublicMedia } from '../../common/net/public-fetch';
import type { TelegramService } from '../../channels/services/telegram.service';
import type { InstagramService } from '../../channels/services/instagram.service';
import type { FacebookService } from '../../channels/services/facebook.service';
import type { DiscordService } from '../../channels/services/discord.service';
import type { MastodonService } from '../../channels/services/mastodon.service';
import type { WhatsAppService } from '../../channels/services/whatsapp.service';
import type { VoiceNoteService } from '../../media/voice-note.service';
import { WhatsAppDmAdapter } from './whatsapp-dm.adapter';
import { TelegramDmAdapter } from './telegram-dm.adapter';
import { InstagramDmAdapter } from './instagram-dm.adapter';
import { FacebookDmAdapter } from './facebook-dm.adapter';
import { DiscordDmAdapter } from './discord-dm.adapter';
import { MastodonDmAdapter } from './mastodon-dm.adapter';
import type { ResolvedChannel } from './inbox-adapter.interface';

jest.mock('../../common/net/public-fetch', () => {
  const actual = jest.requireActual<
    typeof import('../../common/net/public-fetch')
  >('../../common/net/public-fetch');
  return { ...actual, fetchPublicMedia: jest.fn() };
});
const mockedFetch = fetchPublicMedia as unknown as jest.Mock;

const channel = (platform: ResolvedChannel['platform']): ResolvedChannel => ({
  id: 1,
  workspaceId: 'ws',
  platform,
  platformAccountId: '1010',
  accessToken: 'tok',
  metadata: { phoneNumberId: '1010' },
  username: null,
  accountName: 'My Biz',
  profilePictureUrl: null,
});

const IMAGE = {
  kind: 'image' as const,
  url: 'https://pub.r2.dev/a.jpg',
  contentType: 'image/jpeg',
};
const PDF = {
  kind: 'file' as const,
  url: 'https://pub.r2.dev/b.pdf',
  contentType: 'application/pdf',
  name: 'b.pdf',
};
const AUDIO = {
  kind: 'audio' as const,
  url: 'https://pub.r2.dev/c.mp3',
  contentType: 'audio/mpeg',
};

const callArgs = (fn: jest.Mock, i: number): unknown[] =>
  fn.mock.calls[i] as unknown[];

beforeEach(() => mockedFetch.mockReset());

describe('WhatsApp reply context', () => {
  function build() {
    const wa = {
      sendText: jest.fn().mockResolvedValue({ messageId: 'wamid.T' }),
      sendMedia: jest.fn().mockResolvedValue({ messageId: 'wamid.M' }),
    };
    const adapter = new WhatsAppDmAdapter(
      wa as unknown as WhatsAppService,
      { ensureOggUrl: jest.fn() } as unknown as VoiceNoteService,
    );
    return { wa, adapter };
  }

  it('a text reply carries the parent message id', async () => {
    const { wa, adapter } = build();
    await adapter.sendDm(channel('whatsapp'), '1010:155', 'hi', {
      replyToPlatformId: 'wamid.P',
    });
    expect(callArgs(wa.sendText, 0)).toEqual([
      'tok',
      '1010',
      '155',
      'hi',
      'wamid.P',
    ]);
  });

  it('only the first media message carries it', async () => {
    const { wa, adapter } = build();
    await adapter.sendDmWithAttachments(
      channel('whatsapp'),
      '1010:155',
      'see',
      [IMAGE, PDF],
      { replyToPlatformId: 'wamid.P' },
    );
    expect(callArgs(wa.sendMedia, 0)[4]).toBe('wamid.P');
    expect(callArgs(wa.sendMedia, 1)).toHaveLength(4);
  });

  it('a text sent after the media (no caption fits) does not carry it again', async () => {
    const { wa, adapter } = build();
    await adapter.sendDmWithAttachments(
      channel('whatsapp'),
      '1010:155',
      'listen',
      [AUDIO],
      { replyToPlatformId: 'wamid.P' },
    );
    expect(callArgs(wa.sendMedia, 0)[4]).toBe('wamid.P');
    expect(callArgs(wa.sendText, 0)).toHaveLength(4);
  });
});

describe('Telegram reply', () => {
  it('a text reply passes replyToMessageId as a number', async () => {
    const sendMessage = jest
      .fn()
      .mockResolvedValue({ message_id: 9, date: 1_700_000_000 });
    const adapter = new TelegramDmAdapter(
      { forToken: () => ({ sendMessage }) } as unknown as TelegramService,
      {} as VoiceNoteService,
    );
    await adapter.sendDm(channel('telegram'), '42', 'hi', {
      replyToPlatformId: '55',
    });
    expect(sendMessage).toHaveBeenCalledWith('42', 'hi', {
      replyToMessageId: 55,
    });
  });

  it('only the first upload replies', async () => {
    mockedFetch.mockImplementation(() =>
      Promise.resolve(new Response('bytes')),
    );
    const sent = { message_id: 9, date: 1_700_000_000 };
    const sendPhoto = jest.fn().mockResolvedValue(sent);
    const sendDocument = jest.fn().mockResolvedValue(sent);
    const adapter = new TelegramDmAdapter(
      {
        forToken: () => ({ sendPhoto, sendDocument }),
      } as unknown as TelegramService,
      {} as VoiceNoteService,
    );
    await adapter.sendDmWithAttachments(
      channel('telegram'),
      '42',
      'see',
      [IMAGE, PDF],
      { replyToPlatformId: '55' },
    );
    expect(callArgs(sendPhoto, 0)[5]).toEqual({ replyToMessageId: 55 });
    expect(callArgs(sendDocument, 0)).toHaveLength(5);
  });
});

describe('Discord reply', () => {
  function build() {
    const discord = {
      createMessage: jest.fn().mockResolvedValue({ id: 'm1', channelId: 'c1' }),
      downloadAttachment: jest
        .fn()
        .mockResolvedValue({ buffer: Buffer.from('x') }),
    };
    const adapter = new DiscordDmAdapter(discord as unknown as DiscordService);
    return { discord, adapter };
  }

  it('a text reply sets messageReferenceId', async () => {
    const { discord, adapter } = build();
    await adapter.sendDm(channel('discord'), 'c1', 'hi', {
      replyToPlatformId: 'p1',
    });
    expect(discord.createMessage).toHaveBeenCalledWith('c1', {
      content: 'hi',
      messageReferenceId: 'p1',
    });
  });

  it('a message with files sets it too (Discord sends them as one message)', async () => {
    const { discord, adapter } = build();
    await adapter.sendDmWithAttachments(
      channel('discord'),
      'c1',
      'see',
      [IMAGE],
      { replyToPlatformId: 'p1' },
    );
    expect(callArgs(discord.createMessage, 0)[1]).toEqual(
      expect.objectContaining({ messageReferenceId: 'p1' }),
    );
  });
});

describe('Mastodon reply', () => {
  function build() {
    const mastodon = {
      sendDirectMessage: jest.fn().mockResolvedValue({}),
      sendDirectMessageWithAttachments: jest.fn().mockResolvedValue({}),
    };
    const adapter = new MastodonDmAdapter(
      mastodon as unknown as MastodonService,
    );
    return { mastodon, adapter };
  }

  it('a text reply answers the chosen status', async () => {
    const { mastodon, adapter } = build();
    const ch = channel('mastodon');
    await adapter.sendDm(ch, 'm:x', 'hi', { replyToPlatformId: 's9' });
    expect(mastodon.sendDirectMessage).toHaveBeenCalledWith(ch, 'm:x', 'hi', {
      inReplyToId: 's9',
    });
  });

  it('a reply with media answers the chosen status', async () => {
    const { mastodon, adapter } = build();
    await adapter.sendDmWithAttachments(
      channel('mastodon'),
      'm:x',
      'see',
      [IMAGE],
      { replyToPlatformId: 's9' },
    );
    expect(callArgs(mastodon.sendDirectMessageWithAttachments, 0)[4]).toEqual({
      inReplyToId: 's9',
    });
  });

  it('without a target it calls exactly as before', async () => {
    const { mastodon, adapter } = build();
    await adapter.sendDm(channel('mastodon'), 'm:x', 'hi');
    expect(callArgs(mastodon.sendDirectMessage, 0)).toHaveLength(3);
  });
});

describe('Messenger reply', () => {
  function build() {
    const fb = {
      sendMessengerMessage: jest.fn().mockResolvedValue({}),
      sendMessengerAttachmentMessage: jest.fn().mockResolvedValue({}),
    };
    const adapter = new FacebookDmAdapter(fb as unknown as FacebookService);
    return { fb, adapter };
  }

  it('a text reply passes replyToMid last', async () => {
    const { fb, adapter } = build();
    await adapter.sendDm(channel('facebook'), 'page:psid', 'hi', {
      replyToPlatformId: 'm_P',
    });
    expect(callArgs(fb.sendMessengerMessage, 0)).toEqual([
      '1010',
      'tok',
      'psid',
      'hi',
      'm_P',
    ]);
  });

  it('only the first attachment message replies', async () => {
    const { fb, adapter } = build();
    await adapter.sendDmWithAttachments(
      channel('facebook'),
      'page:psid',
      'see',
      [IMAGE, PDF],
      { replyToPlatformId: 'm_P' },
    );
    expect(callArgs(fb.sendMessengerAttachmentMessage, 0)).toEqual([
      '1010',
      'tok',
      'psid',
      { kind: 'image', url: IMAGE.url },
      'see',
      'm_P',
    ]);
    expect(callArgs(fb.sendMessengerAttachmentMessage, 1)).toHaveLength(4);
  });
});

describe('Instagram reply', () => {
  function build() {
    const ig = {
      sendDirectMessage: jest.fn().mockResolvedValue({}),
      sendDirectAttachmentMessage: jest.fn().mockResolvedValue({}),
    };
    const adapter = new InstagramDmAdapter(ig as unknown as InstagramService);
    return { ig, adapter };
  }

  it('a text reply passes replyToMid last', async () => {
    const { ig, adapter } = build();
    await adapter.sendDm(channel('instagram'), 'ig:sid', 'hi', {
      replyToPlatformId: 'm_P',
    });
    expect(callArgs(ig.sendDirectMessage, 0)).toEqual([
      '1010',
      'tok',
      'ig:sid',
      'hi',
      'm_P',
    ]);
  });

  it('only the first attachment message replies', async () => {
    const { ig, adapter } = build();
    await adapter.sendDmWithAttachments(
      channel('instagram'),
      'ig:sid',
      'see',
      [IMAGE, PDF],
      { replyToPlatformId: 'm_P' },
    );
    expect(callArgs(ig.sendDirectAttachmentMessage, 0)).toEqual([
      '1010',
      'tok',
      'ig:sid',
      { kind: 'image', url: IMAGE.url },
      'see',
      'm_P',
    ]);
    expect(callArgs(ig.sendDirectAttachmentMessage, 1)).toHaveLength(4);
  });
});
