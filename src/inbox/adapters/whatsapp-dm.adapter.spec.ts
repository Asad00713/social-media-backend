import { WhatsAppDmAdapter } from './whatsapp-dm.adapter';
import type { ResolvedChannel } from './inbox-adapter.interface';

const channel = (): ResolvedChannel => ({
  id: 1,
  workspaceId: 'ws',
  platform: 'whatsapp',
  platformAccountId: '1010',
  accessToken: 'tok',
  metadata: { phoneNumberId: '1010' },
  username: null,
  accountName: 'My Biz',
  profilePictureUrl: null,
});

describe('WhatsAppDmAdapter', () => {
  it('sends to the wa_id parsed from conversationId', async () => {
    const wa = {
      sendText: jest.fn().mockResolvedValue({ messageId: 'wamid.X' }),
    } as any;
    const adapter = new WhatsAppDmAdapter(wa, {} as any);
    const res = await adapter.sendDm(channel(), '1010:15551234567', 'hello');
    expect(wa.sendText).toHaveBeenCalledWith(
      'tok',
      '1010',
      '15551234567',
      'hello',
    );
    expect(res.conversationId).toBe('1010:15551234567');
    expect(res.platformItemId).toBe('wamid.X');
  });

  it('reports the 24h window closed when last inbound > 24h ago', async () => {
    const adapter = new WhatsAppDmAdapter({} as any, {} as any);
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    const state = await adapter.getReplyWindowState(channel(), '1010:999', old);
    expect(state.canReply).toBe(false);
  });

  it('reports the window open within 24h', async () => {
    const adapter = new WhatsAppDmAdapter({} as any, {} as any);
    const recent = new Date(Date.now() - 1000);
    const state = await adapter.getReplyWindowState(
      channel(),
      '1010:999',
      recent,
    );
    expect(state.canReply).toBe(true);
  });

  it('has no readable history (push-only)', async () => {
    const adapter = new WhatsAppDmAdapter({} as any, {} as any);
    expect(await adapter.listConversations(channel())).toEqual([]);
    expect(
      await adapter.fetchConversationMessages(channel(), '1010:999'),
    ).toEqual([]);
  });
});

describe('WhatsAppDmAdapter.sendDmWithAttachments', () => {
  it('sends an image carrying the text as caption', async () => {
    const wa = {
      sendMedia: jest.fn().mockResolvedValue({ messageId: 'wamid.IMG' }),
      sendText: jest.fn(),
    } as any;
    const adapter = new WhatsAppDmAdapter(wa, {} as any);
    const res = await adapter.sendDmWithAttachments(
      channel(),
      '1010:15551234567',
      'caption!',
      [{ kind: 'image', url: 'https://r2/x.jpg', contentType: 'image/jpeg' }],
    );
    expect(wa.sendMedia).toHaveBeenCalledWith('tok', '1010', '15551234567', {
      type: 'image',
      link: 'https://r2/x.jpg',
      caption: 'caption!',
      filename: undefined,
    });
    expect(wa.sendText).not.toHaveBeenCalled();
    expect(res.platformItemId).toBe('wamid.IMG');
  });

  it('sends a voice note then the text as a separate message (audio has no caption)', async () => {
    const wa = {
      sendMedia: jest.fn().mockResolvedValue({ messageId: 'wamid.AUD' }),
      sendText: jest.fn().mockResolvedValue({ messageId: 'wamid.TXT' }),
    } as any;
    const voiceNotes = {
      ensureOggUrl: jest.fn().mockResolvedValue('https://r2/v.opus.ogg'),
    };
    const adapter = new WhatsAppDmAdapter(wa, voiceNotes as any);
    const res = await adapter.sendDmWithAttachments(
      channel(),
      '1010:15551234567',
      'hello',
      [{ kind: 'voice', url: 'https://r2/v.wav', contentType: 'audio/wav' }],
    );
    expect(wa.sendMedia).toHaveBeenCalledWith('tok', '1010', '15551234567', {
      type: 'audio',
      link: 'https://r2/v.opus.ogg',
      caption: undefined,
      filename: undefined,
      voice: true,
    });
    expect(wa.sendText).toHaveBeenCalledWith(
      'tok',
      '1010',
      '15551234567',
      'hello',
    );
    expect(res.platformItemId).toBe('wamid.TXT');
  });

  it('falls back to sendDm when there are no attachments', async () => {
    const wa = {
      sendText: jest.fn().mockResolvedValue({ messageId: 'wamid.X' }),
      sendMedia: jest.fn(),
    } as any;
    const adapter = new WhatsAppDmAdapter(wa, {} as any);
    await adapter.sendDmWithAttachments(channel(), '1010:999', 'hi', []);
    expect(wa.sendText).toHaveBeenCalled();
    expect(wa.sendMedia).not.toHaveBeenCalled();
  });
});

describe('WhatsAppDmAdapter.sendTemplateDm', () => {
  const run = (renderedText?: string) => {
    const wa = {
      sendTemplate: jest.fn().mockResolvedValue({ messageId: 'wamid.T' }),
    } as any;
    const adapter = new WhatsAppDmAdapter(wa, {} as any);
    const components = [
      { type: 'body', parameters: [{ type: 'text', text: 'Amy' }] },
    ];
    return {
      wa,
      components,
      result: adapter.sendTemplateDm(
        channel(),
        '1010:15551234567',
        'order_confirmation',
        'en_US',
        components,
        renderedText,
      ),
    };
  };

  it('stores the rendered text as the message text', async () => {
    const { wa, components, result } = run('Hi Amy, your order is ready');
    const res = await result;
    expect(wa.sendTemplate).toHaveBeenCalledWith(
      'tok',
      '1010',
      '15551234567',
      'order_confirmation',
      'en_US',
      components,
    );
    expect(res.text).toBe('Hi Amy, your order is ready');
    expect(res.platformItemId).toBe('wamid.T');
  });

  it('falls back to [template] name when no text is given', async () => {
    const { result } = run();
    expect((await result).text).toBe('[template] order_confirmation');
  });

  describe('canonical wa_id from Meta', () => {
    const send = (waId: string | null, typed = '1010:551187654321') => {
      const wa = {
        sendTemplate: jest
          .fn()
          .mockResolvedValue({ messageId: 'wamid.T', waId }),
      } as unknown as ConstructorParameters<typeof WhatsAppDmAdapter>[0];
      return new WhatsAppDmAdapter(wa, {} as any).sendTemplateDm(
        channel(),
        typed,
        'order_confirmation',
        'en_US',
      );
    };

    it('moves the conversation to the wa_id Meta returned when it differs', async () => {
      const res = await send('5511987654321');
      expect(res.conversationId).toBe('1010:5511987654321');
    });

    it('keeps the typed conversation when Meta returned no wa_id', async () => {
      const res = await send(null);
      expect(res.conversationId).toBe('1010:551187654321');
    });

    it('keeps a BSUID-typed conversation: a phone number never replaces it', async () => {
      const typed = '1010:US.13491208655302741918';
      const res = await send('923001234567', typed);
      expect(res.conversationId).toBe(typed);
    });

    it('keeps the typed conversation when Meta returned the same wa_id', async () => {
      const res = await send('551187654321');
      expect(res.conversationId).toBe('1010:551187654321');
    });
  });
});
