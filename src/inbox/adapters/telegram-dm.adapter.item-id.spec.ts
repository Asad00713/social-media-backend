// Telegram numbers messages per chat, so every id the adapter returns is
// chat-qualified (`chat:message`), and every id it hands back to the Bot API
// (reply, delete, edit, react) has the message id parsed out of it. A bare
// legacy id still works, in the conversation's own chat; an id of another
// chat is a 400 before any call.
import { BadRequestException } from '@nestjs/common';
import { fetchPublicMedia } from '../../common/net/public-fetch';
import type { TelegramService } from '../../channels/services/telegram.service';
import type { VoiceNoteService } from '../../media/voice-note.service';
import { TelegramDmAdapter } from './telegram-dm.adapter';
import type { ResolvedChannel } from './inbox-adapter.interface';

jest.mock('../../common/net/public-fetch', () => {
  const actual = jest.requireActual<
    typeof import('../../common/net/public-fetch')
  >('../../common/net/public-fetch');
  return { ...actual, fetchPublicMedia: jest.fn() };
});
const mockedFetch = fetchPublicMedia as unknown as jest.Mock;

const CHANNEL: ResolvedChannel = {
  id: 1,
  workspaceId: 'ws',
  platform: 'telegram',
  platformAccountId: '999',
  accessToken: 'tok',
  metadata: {},
  username: null,
  accountName: 'Bot',
  profilePictureUrl: null,
};

const GROUP = '-1001234';
const PIN = { latitude: 1, longitude: 2, name: null, address: null };

function build() {
  let next = 5;
  const sent = () =>
    Promise.resolve({ message_id: next++, date: 1_700_000_000 });
  const client = {
    sendMessage: jest.fn(sent),
    sendPhoto: jest.fn(sent),
    sendContact: jest.fn(sent),
    sendLocation: jest.fn(sent),
    deleteMessage: jest.fn(() => Promise.resolve(true)),
    editMessageText: jest.fn(() => Promise.resolve()),
    setMessageReaction: jest.fn(() => Promise.resolve()),
  };
  const adapter = new TelegramDmAdapter(
    { forToken: () => client } as unknown as TelegramService,
    {} as VoiceNoteService,
  );
  return { adapter, client };
}

const photo = (n: number) => ({
  kind: 'image' as const,
  url: `https://pub.r2.dev/${n}.jpg`,
  contentType: 'image/jpeg',
});

describe('Telegram DM adapter: chat-qualified ids out', () => {
  it('two chats each getting message 5 come back as two distinct ids', async () => {
    const a = build();
    const b = build();
    const outA = await a.adapter.sendDm(CHANNEL, '100', 'hi');
    const outB = await b.adapter.sendDm(CHANNEL, '200', 'hi');
    expect(outA.platformItemId).toBe('100:5');
    expect(outB.platformItemId).toBe('200:5');
  });

  it('a group chat keeps its minus sign', async () => {
    const { adapter } = build();
    const out = await adapter.sendDm(CHANNEL, GROUP, 'hi');
    expect(out).toMatchObject({
      conversationId: GROUP,
      platformItemId: `${GROUP}:5`,
    });
  });

  it('an album is stored by its last message; the rest are qualified aliases', async () => {
    mockedFetch.mockImplementation(() =>
      Promise.resolve(new Response('bytes')),
    );
    const { adapter } = build();
    const out = await adapter.sendDmWithAttachments(CHANNEL, '100', 'look', [
      photo(1),
      photo(2),
      photo(3),
    ]);
    expect(out.platformItemId).toBe('100:7');
    expect(out.platformAliasIds).toEqual(['100:5', '100:6']);
  });

  it('a card comes back qualified', async () => {
    const { adapter } = build();
    const out = await adapter.sendDmCard(CHANNEL, '100', {
      location: PIN,
    });
    expect(out.platformItemId).toBe('100:5');
  });
});

describe('Telegram DM adapter: ids back to the Bot API', () => {
  it('a reply to a qualified or a bare legacy parent sends its message id', async () => {
    const { adapter, client } = build();
    await adapter.sendDm(CHANNEL, '100', 'a', { replyToPlatformId: '100:3' });
    await adapter.sendDm(CHANNEL, '100', 'b', { replyToPlatformId: '3' });
    await adapter.sendDm(CHANNEL, GROUP, 'c', {
      replyToPlatformId: `${GROUP}:4`,
    });
    expect(client.sendMessage.mock.calls).toEqual([
      ['100', 'a', { replyToMessageId: 3 }],
      ['100', 'b', { replyToMessageId: 3 }],
      [GROUP, 'c', { replyToMessageId: 4 }],
    ]);
  });

  it('a card or an upload replies with the parsed id too', async () => {
    mockedFetch.mockImplementation(() =>
      Promise.resolve(new Response('bytes')),
    );
    const { adapter, client } = build();
    await adapter.sendDmCard(
      CHANNEL,
      '100',
      { location: PIN },
      { replyToPlatformId: '100:3' },
    );
    expect(client.sendLocation).toHaveBeenCalledWith('100', 1, 2, {
      replyToMessageId: 3,
    });
    await adapter.sendDmWithAttachments(CHANNEL, '100', '', [photo(1)], {
      replyToPlatformId: '100:3',
    });
    expect((client.sendPhoto.mock.calls[0] as unknown[])[5]).toEqual({
      replyToMessageId: 3,
    });
  });

  it('an unreadable parent replies to nothing, as before', async () => {
    const { adapter, client } = build();
    await adapter.sendDm(CHANNEL, '100', 'a', { replyToPlatformId: 'abc' });
    expect(client.sendMessage).toHaveBeenCalledWith('100', 'a');
  });

  it('a parent of another chat is a 400 and nothing is sent', async () => {
    const { adapter, client } = build();
    await expect(
      adapter.sendDm(CHANNEL, '100', 'a', { replyToPlatformId: '200:3' }),
    ).rejects.toThrow(BadRequestException);
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it('delete, edit and react parse a qualified id, a group id and a bare legacy id', async () => {
    const { adapter, client } = build();
    await adapter.deleteDm(CHANNEL, '100', '100:5');
    await adapter.deleteDm(CHANNEL, GROUP, `${GROUP}:6`);
    await adapter.deleteDm(CHANNEL, '100', '7');
    expect(client.deleteMessage.mock.calls).toEqual([
      ['100', 5],
      [GROUP, 6],
      ['100', 7],
    ]);

    await adapter.editDm(CHANNEL, '100', '100:5', 'x');
    await adapter.editDm(CHANNEL, GROUP, `${GROUP}:6`, 'y');
    await adapter.editDm(CHANNEL, '100', '7', 'z');
    expect(client.editMessageText.mock.calls).toEqual([
      ['100', 5, 'x'],
      [GROUP, 6, 'y'],
      ['100', 7, 'z'],
    ]);

    await adapter.reactToDm(CHANNEL, '100', '100:5', '👍');
    await adapter.reactToDm(CHANNEL, GROUP, `${GROUP}:6`, null);
    await adapter.reactToDm(CHANNEL, '100', '7', '🔥');
    expect(client.setMessageReaction.mock.calls).toEqual([
      ['100', 5, '👍'],
      [GROUP, 6, null],
      ['100', 7, '🔥'],
    ]);
  });

  it('an id of another chat is a 400 before any call', async () => {
    const { adapter, client } = build();
    await expect(adapter.deleteDm(CHANNEL, '100', '200:5')).rejects.toThrow(
      BadRequestException,
    );
    await expect(adapter.editDm(CHANNEL, '100', '200:5', 'x')).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      adapter.reactToDm(CHANNEL, '100', `${GROUP}:5`, '👍'),
    ).rejects.toThrow(BadRequestException);
    expect(client.deleteMessage).not.toHaveBeenCalled();
    expect(client.editMessageText).not.toHaveBeenCalled();
    expect(client.setMessageReaction).not.toHaveBeenCalled();
  });

  it('an unreadable id is a 400 before any call, delete included', async () => {
    const { adapter, client } = build();
    await expect(adapter.deleteDm(CHANNEL, '100', 'abc')).rejects.toThrow(
      BadRequestException,
    );
    expect(client.deleteMessage).not.toHaveBeenCalled();
  });
});
