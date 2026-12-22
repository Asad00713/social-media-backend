// One send can go out as several platform messages (one per attachment, or a
// text after the media) but is stored as ONE row. The adapter keeps the id
// the row is stored under as it was and names every other id of the send in
// `platformAliasIds`, so a reply to any of them finds the row. A send that is
// one platform message names none.
import { fetchPublicMedia } from '../../common/net/public-fetch';
import type { TelegramService } from '../../channels/services/telegram.service';
import type { InstagramService } from '../../channels/services/instagram.service';
import type { FacebookService } from '../../channels/services/facebook.service';
import type { WhatsAppService } from '../../channels/services/whatsapp.service';
import type { VoiceNoteService } from '../../media/voice-note.service';
import { WhatsAppDmAdapter } from './whatsapp-dm.adapter';
import { TelegramDmAdapter } from './telegram-dm.adapter';
import { InstagramDmAdapter } from './instagram-dm.adapter';
import { FacebookDmAdapter } from './facebook-dm.adapter';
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

const photo = (n: number) => ({
  kind: 'image' as const,
  url: `https://pub.r2.dev/${n}.jpg`,
  contentType: 'image/jpeg',
});
const AUDIO = {
  kind: 'audio' as const,
  url: 'https://pub.r2.dev/c.mp3',
  contentType: 'audio/mpeg',
};

/** A mock that answers each call with the next id. */
function ids<T>(make: (id: string) => T, ...seq: string[]): jest.Mock {
  const fn = jest.fn();
  for (const id of seq) fn.mockResolvedValueOnce(make(id));
  return fn;
}

beforeEach(() => mockedFetch.mockReset());

describe('WhatsApp', () => {
  function build(sendMedia: jest.Mock, sendText: jest.Mock = jest.fn()) {
    return new WhatsAppDmAdapter(
      { sendMedia, sendText } as unknown as WhatsAppService,
      { ensureOggUrl: jest.fn() } as unknown as VoiceNoteService,
    );
  }
  const wamid = (messageId: string) => ({ messageId });

  it('3 photos: stored by the last wamid, the first two are aliases', async () => {
    const adapter = build(ids(wamid, 'wamid.1', 'wamid.2', 'wamid.3'));
    const out = await adapter.sendDmWithAttachments(
      channel('whatsapp'),
      '1010:155',
      'look',
      [photo(1), photo(2), photo(3)],
    );
    expect(out.platformItemId).toBe('wamid.3');
    expect(out.platformAliasIds).toEqual(['wamid.1', 'wamid.2']);
  });

  it('a voice/audio and then its text: the media id is the alias', async () => {
    const adapter = build(ids(wamid, 'wamid.A'), ids(wamid, 'wamid.T'));
    const out = await adapter.sendDmWithAttachments(
      channel('whatsapp'),
      '1010:155',
      'listen',
      [AUDIO],
    );
    expect(out.platformItemId).toBe('wamid.T');
    expect(out.platformAliasIds).toEqual(['wamid.A']);
  });

  it('one message: no aliases key', async () => {
    const adapter = build(ids(wamid, 'wamid.1'), ids(wamid, 'wamid.T'));
    const media = await adapter.sendDmWithAttachments(
      channel('whatsapp'),
      '1010:155',
      'look',
      [photo(1)],
    );
    expect(media).not.toHaveProperty('platformAliasIds');
    const text = await adapter.sendDm(channel('whatsapp'), '1010:155', 'hi');
    expect(text).not.toHaveProperty('platformAliasIds');
  });
});

describe('Telegram', () => {
  const msg = (id: string) => ({ message_id: Number(id), date: 1_700_000_000 });

  it('3 photos: stored by the last message, the first two are aliases', async () => {
    mockedFetch.mockImplementation(() =>
      Promise.resolve(new Response('bytes')),
    );
    const sendPhoto = ids(msg, '11', '12', '13');
    const adapter = new TelegramDmAdapter(
      { forToken: () => ({ sendPhoto }) } as unknown as TelegramService,
      {} as VoiceNoteService,
    );
    const out = await adapter.sendDmWithAttachments(
      channel('telegram'),
      '42',
      'look',
      [photo(1), photo(2), photo(3)],
    );
    // Chat-qualified: Telegram numbers messages per chat.
    expect(out.platformItemId).toBe('42:13');
    expect(out.platformAliasIds).toEqual(['42:11', '42:12']);
  });

  it('one photo: no aliases key', async () => {
    mockedFetch.mockImplementation(() =>
      Promise.resolve(new Response('bytes')),
    );
    const sendPhoto = ids(msg, '11');
    const adapter = new TelegramDmAdapter(
      { forToken: () => ({ sendPhoto }) } as unknown as TelegramService,
      {} as VoiceNoteService,
    );
    const out = await adapter.sendDmWithAttachments(
      channel('telegram'),
      '42',
      'look',
      [photo(1)],
    );
    expect(out).not.toHaveProperty('platformAliasIds');
  });
});

describe('Messenger and Instagram', () => {
  const created = (platformItemId: string, platformAliasIds?: string[]) => ({
    conversationId: 'c',
    platformItemId,
    text: '',
    platformCreatedAt: new Date(),
    ...(platformAliasIds ? { platformAliasIds } : {}),
  });

  it('Messenger: stored by the first message; its text and the other attachments are aliases', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce(created('m_1', ['m_text']))
      .mockResolvedValueOnce(created('m_2'))
      .mockResolvedValueOnce(created('m_3'));
    const adapter = new FacebookDmAdapter({
      sendMessengerAttachmentMessage: send,
    } as unknown as FacebookService);
    const out = await adapter.sendDmWithAttachments(
      channel('facebook'),
      'page:psid',
      'look',
      [photo(1), photo(2), photo(3)],
    );
    expect(out.platformItemId).toBe('m_1');
    expect(out.platformAliasIds).toEqual(['m_text', 'm_2', 'm_3']);
  });

  it('Instagram: stored by the first message; its text and the other attachments are aliases', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce(created('m_1', ['m_text']))
      .mockResolvedValueOnce(created('m_2'));
    const adapter = new InstagramDmAdapter({
      sendDirectAttachmentMessage: send,
    } as unknown as InstagramService);
    const out = await adapter.sendDmWithAttachments(
      channel('instagram'),
      'ig:sid',
      'look',
      [photo(1), photo(2)],
    );
    expect(out.platformItemId).toBe('m_1');
    expect(out.platformAliasIds).toEqual(['m_text', 'm_2']);
  });

  it('one attachment and no text: no aliases key', async () => {
    const fb = new FacebookDmAdapter({
      sendMessengerAttachmentMessage: jest
        .fn()
        .mockResolvedValue(created('m_1')),
    } as unknown as FacebookService);
    const ig = new InstagramDmAdapter({
      sendDirectAttachmentMessage: jest.fn().mockResolvedValue(created('m_1')),
    } as unknown as InstagramService);
    const a = await fb.sendDmWithAttachments(
      channel('facebook'),
      'page:psid',
      '',
      [photo(1)],
    );
    const b = await ig.sendDmWithAttachments(
      channel('instagram'),
      'ig:sid',
      '',
      [photo(1)],
    );
    expect(a).not.toHaveProperty('platformAliasIds');
    expect(b).not.toHaveProperty('platformAliasIds');
  });
});
