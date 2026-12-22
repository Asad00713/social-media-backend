import { BadRequestException } from '@nestjs/common';
import { fetchPublicMedia } from '../../common/net/public-fetch';
import type { TelegramService } from '../../channels/services/telegram.service';
import type { InstagramService } from '../../channels/services/instagram.service';
import type { VoiceNoteService } from '../../media/voice-note.service';
import { WhatsAppDmAdapter } from './whatsapp-dm.adapter';
import { TelegramDmAdapter } from './telegram-dm.adapter';
import { InstagramDmAdapter } from './instagram-dm.adapter';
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

const WAV_URL = 'https://pub.r2.dev/inbox/voice/ws/u/1-a.wav';
const OGG_URL = 'https://pub.r2.dev/derived/voice-ogg/abc.ogg';
const voiceNote = {
  kind: 'voice' as const,
  url: WAV_URL,
  contentType: 'audio/wav',
};

function voiceNotes() {
  return {
    ensureOggUrl: jest.fn().mockResolvedValue(OGG_URL),
    toOggOpus: jest.fn().mockResolvedValue(Buffer.from('OggS')),
  };
}

/** Argument `n` of call `i` of a jest mock. */
const argOf = (fn: jest.Mock, i: number, n: number): unknown =>
  (fn.mock.calls[i] as unknown[])[n];

beforeEach(() => mockedFetch.mockReset());

describe('WhatsApp voice notes', () => {
  it('sends a recording as a real voice note: an Ogg/Opus copy, flagged voice', async () => {
    const wa = {
      sendMedia: jest.fn().mockResolvedValue({ messageId: 'wamid.V' }),
      sendText: jest.fn(),
    };
    const notes = voiceNotes();
    const adapter = new WhatsAppDmAdapter(
      wa as never,
      notes as unknown as VoiceNoteService,
    );

    const res = await adapter.sendDmWithAttachments(
      channel('whatsapp'),
      '1010:15551234567',
      '',
      [voiceNote],
    );

    expect(notes.ensureOggUrl).toHaveBeenCalledWith(WAV_URL);
    expect(wa.sendMedia).toHaveBeenCalledWith('tok', '1010', '15551234567', {
      type: 'audio',
      link: OGG_URL,
      caption: undefined,
      filename: undefined,
      voice: true,
    });
    expect(res.platformItemId).toBe('wamid.V');
  });

  it('sends an uploaded audio file as it is, without the voice flag', async () => {
    const wa = {
      sendMedia: jest.fn().mockResolvedValue({ messageId: 'wamid.A' }),
      sendText: jest.fn(),
    };
    const notes = voiceNotes();
    const adapter = new WhatsAppDmAdapter(
      wa as never,
      notes as unknown as VoiceNoteService,
    );

    await adapter.sendDmWithAttachments(channel('whatsapp'), '1010:1555', '', [
      { kind: 'audio', url: 'https://r2/song.mp3', contentType: 'audio/mpeg' },
    ]);

    expect(notes.ensureOggUrl).not.toHaveBeenCalled();
    expect(argOf(wa.sendMedia, 0, 3)).toEqual(
      expect.objectContaining({ type: 'audio', link: 'https://r2/song.mp3' }),
    );
    expect(argOf(wa.sendMedia, 0, 3)).not.toHaveProperty('voice');
  });

  it('sends nothing when the recording cannot be converted', async () => {
    const wa = { sendMedia: jest.fn(), sendText: jest.fn() };
    const notes = voiceNotes();
    notes.ensureOggUrl.mockRejectedValue(
      new BadRequestException('This voice note could not be converted'),
    );
    const adapter = new WhatsAppDmAdapter(
      wa as never,
      notes as unknown as VoiceNoteService,
    );

    await expect(
      adapter.sendDmWithAttachments(channel('whatsapp'), '1010:1555', 'hi', [
        voiceNote,
      ]),
    ).rejects.toThrow(/could not be converted/);
    expect(wa.sendMedia).not.toHaveBeenCalled();
    expect(wa.sendText).not.toHaveBeenCalled();
  });
});

describe('Telegram voice notes', () => {
  it('sends a recording through sendVoice as Ogg/Opus', async () => {
    mockedFetch.mockResolvedValue(new Response('RIFF wav bytes'));
    const sendVoice = jest
      .fn()
      .mockResolvedValue({ message_id: 7, date: 1_700_000_000 });
    const notes = voiceNotes();
    const adapter = new TelegramDmAdapter(
      { forToken: () => ({ sendVoice }) } as unknown as TelegramService,
      notes as unknown as VoiceNoteService,
    );

    const res = await adapter.sendDmWithAttachments(
      channel('telegram'),
      '42',
      'listen',
      [voiceNote],
    );

    expect(String(argOf(notes.toOggOpus, 0, 0))).toBe('RIFF wav bytes');
    expect(sendVoice).toHaveBeenCalledWith(
      '42',
      Buffer.from('OggS'),
      'voice.ogg',
      'audio/ogg',
      'listen',
    );
    expect(res.platformItemId).toBe('42:7');
  });
});

describe('Telegram voice notes, converted before anything goes', () => {
  it('sends nothing when a later voice note cannot be converted', async () => {
    mockedFetch.mockImplementation(() =>
      Promise.resolve(new Response('bytes')),
    );
    const sendPhoto = jest.fn();
    const sendVoice = jest.fn();
    const notes = voiceNotes();
    notes.toOggOpus.mockRejectedValue(
      new BadRequestException('This voice note could not be read.'),
    );
    const adapter = new TelegramDmAdapter(
      {
        forToken: () => ({ sendPhoto, sendVoice }),
      } as unknown as TelegramService,
      notes as unknown as VoiceNoteService,
    );

    await expect(
      adapter.sendDmWithAttachments(channel('telegram'), '42', '', [
        { kind: 'image', url: 'https://r2/a.jpg', contentType: 'image/jpeg' },
        voiceNote,
      ]),
    ).rejects.toThrow(/could not be read/);
    expect(sendPhoto).not.toHaveBeenCalled();
    expect(sendVoice).not.toHaveBeenCalled();
  });
});

describe('Instagram documents', () => {
  function igAdapter() {
    const sendDirectAttachmentMessage = jest.fn().mockResolvedValue({
      conversationId: '1010:9',
      platformItemId: 'mid.1',
      text: '',
      platformCreatedAt: new Date(),
    });
    const adapter = new InstagramDmAdapter({
      sendDirectAttachmentMessage,
    } as unknown as InstagramService);
    return { adapter, sendDirectAttachmentMessage };
  }

  it('sends a PDF as a file, not as a picture', async () => {
    const { adapter, sendDirectAttachmentMessage } = igAdapter();
    await adapter.sendDmWithAttachments(channel('instagram'), '1010:9', '', [
      {
        kind: 'file',
        url: 'https://r2/menu.pdf',
        contentType: 'application/pdf',
      },
    ]);
    expect(argOf(sendDirectAttachmentMessage, 0, 3)).toEqual({
      kind: 'file',
      url: 'https://r2/menu.pdf',
    });
  });

  it('knows a PDF by its .pdf name when the type is unknown (a scheduled send)', async () => {
    const { adapter, sendDirectAttachmentMessage } = igAdapter();
    await adapter.sendDmWithAttachments(channel('instagram'), '1010:9', '', [
      {
        kind: 'file',
        url: 'https://r2/inbox/files/ws/u/1-Price%20List.PDF',
        contentType: 'application/octet-stream',
      },
    ]);
    expect(argOf(sendDirectAttachmentMessage, 0, 3)).toEqual({
      kind: 'file',
      url: 'https://r2/inbox/files/ws/u/1-Price%20List.PDF',
    });
  });

  it('refuses a document that is not a PDF, with plain copy, before sending anything', async () => {
    const { adapter, sendDirectAttachmentMessage } = igAdapter();
    const err: unknown = await adapter
      .sendDmWithAttachments(channel('instagram'), '1010:9', 'hi', [
        { kind: 'image', url: 'https://r2/a.jpg', contentType: 'image/jpeg' },
        {
          kind: 'file',
          url: 'https://r2/sheet.xlsx',
          contentType:
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
      ])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toBe(
      'Instagram only takes PDF documents. Send this file as a PDF, or share a link to it.',
    );
    expect(sendDirectAttachmentMessage).not.toHaveBeenCalled();
  });

  it('still sends a voice note as audio and a picture as an image', async () => {
    const { adapter, sendDirectAttachmentMessage } = igAdapter();
    await adapter.sendDmWithAttachments(channel('instagram'), '1010:9', '', [
      voiceNote,
      { kind: 'image', url: 'https://r2/a.jpg', contentType: 'image/jpeg' },
    ]);
    expect(
      sendDirectAttachmentMessage.mock.calls.map((c: unknown[]) => c[3]),
    ).toEqual([
      { kind: 'audio', url: WAV_URL },
      { kind: 'image', url: 'https://r2/a.jpg' },
    ]);
  });
});

describe('documents keep the name they were picked with', () => {
  const R2_PDF = 'https://pub.r2.dev/inbox/files/ws/u/1-3f9a.pdf';

  it('WhatsApp sends a document under its original name, not the R2 key', async () => {
    const wa = {
      sendMedia: jest.fn().mockResolvedValue({ messageId: 'wamid.D' }),
      sendText: jest.fn(),
    };
    const adapter = new WhatsAppDmAdapter(
      wa as never,
      voiceNotes() as unknown as VoiceNoteService,
    );

    await adapter.sendDmWithAttachments(channel('whatsapp'), '1010:1555', '', [
      {
        kind: 'file',
        url: R2_PDF,
        contentType: 'application/pdf',
        name: 'Q3 report.pdf',
        size: 48213,
      },
    ]);

    expect(argOf(wa.sendMedia, 0, 3)).toEqual(
      expect.objectContaining({ type: 'document', filename: 'Q3 report.pdf' }),
    );
  });

  it('WhatsApp falls back to the URL tail when there is no name (an old scheduled send)', async () => {
    const wa = {
      sendMedia: jest.fn().mockResolvedValue({ messageId: 'wamid.D' }),
      sendText: jest.fn(),
    };
    const adapter = new WhatsAppDmAdapter(
      wa as never,
      voiceNotes() as unknown as VoiceNoteService,
    );

    await adapter.sendDmWithAttachments(channel('whatsapp'), '1010:1555', '', [
      { kind: 'file', url: R2_PDF, contentType: 'application/pdf', name: null },
    ]);

    expect(argOf(wa.sendMedia, 0, 3)).toEqual(
      expect.objectContaining({ filename: '1-3f9a.pdf' }),
    );
  });

  it('Telegram uploads a document under its original name', async () => {
    mockedFetch.mockResolvedValue(new Response('%PDF bytes'));
    const sendDocument = jest
      .fn()
      .mockResolvedValue({ message_id: 8, date: 1_700_000_000 });
    const adapter = new TelegramDmAdapter(
      { forToken: () => ({ sendDocument }) } as unknown as TelegramService,
      voiceNotes() as unknown as VoiceNoteService,
    );

    await adapter.sendDmWithAttachments(channel('telegram'), '42', 'here', [
      {
        kind: 'file',
        url: R2_PDF,
        contentType: 'application/pdf',
        name: 'Q3 report.pdf',
      },
    ]);

    expect(argOf(sendDocument, 0, 2)).toBe('Q3 report.pdf');
  });

  it('Telegram still names a voice note voice.ogg, whatever it was called', async () => {
    mockedFetch.mockResolvedValue(new Response('RIFF wav bytes'));
    const sendVoice = jest
      .fn()
      .mockResolvedValue({ message_id: 9, date: 1_700_000_000 });
    const adapter = new TelegramDmAdapter(
      { forToken: () => ({ sendVoice }) } as unknown as TelegramService,
      voiceNotes() as unknown as VoiceNoteService,
    );

    await adapter.sendDmWithAttachments(channel('telegram'), '42', '', [
      { ...voiceNote, name: 'recording.wav' },
    ]);

    expect(argOf(sendVoice, 0, 2)).toBe('voice.ogg');
  });
});
