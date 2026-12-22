import { WhatsAppIngestService } from './whatsapp-ingest.service';
import { WhatsAppMediaRehostService } from './whatsapp-media-rehost.service';

// No test here reaches the network: Meta and R2 are mocks, and both fetches
// are stubbed so a stray call fails loudly.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const REAL_FETCH = global.fetch;
beforeAll(() => {
  global.fetch = jest
    .fn()
    .mockRejectedValue(new Error('fetch is stubbed in this spec')) as never;
});
afterAll(() => {
  global.fetch = REAL_FETCH;
});
afterEach(() => expect(mockUndiciCalls.n).toBe(0));

const channel = { id: 7, workspaceId: 'ws' };

function makeDeps(over: Partial<Record<string, any>> = {}) {
  const inbox = {
    findChannelByPlatformAccount: jest.fn().mockResolvedValue(channel),
    upsertDm: jest.fn().mockResolvedValue({ id: 'row1' }),
  };
  const channelService = { getAccessToken: jest.fn().mockResolvedValue('tok') };
  const whatsapp = {
    downloadMedia: jest.fn().mockResolvedValue({
      buffer: Buffer.from([1]),
      contentType: 'image/jpeg',
    }),
  };
  const r2 = {
    uploadBuffer: jest
      .fn()
      .mockResolvedValue({ key: 'k', publicUrl: 'https://r2/k.jpg' }),
  };
  const contacts = { namesFor: jest.fn().mockResolvedValue(new Map()) };
  const edits = { apply: jest.fn().mockResolvedValue(undefined) };
  const reactions = { applyReaction: jest.fn().mockResolvedValue(true) };
  return {
    inbox,
    channelService,
    whatsapp,
    r2,
    contacts,
    edits,
    reactions,
    ...over,
  };
}

// The real rehost service over the mocks, so the download/upload assertions
// below still prove the same sequence.
function build(d: ReturnType<typeof makeDeps>) {
  const rehost = new WhatsAppMediaRehostService(
    d.channelService as any,
    d.whatsapp as any,
    d.r2 as any,
  );
  return new WhatsAppIngestService(
    d.inbox as any,
    d.contacts as any,
    rehost,
    d.edits as any,
    d.reactions as any,
  );
}

const wrap = (msg: any) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'WABA',
      changes: [
        {
          field: 'messages',
          value: {
            metadata: { phone_number_id: '1010' },
            contacts: [{ profile: { name: 'Asad' }, wa_id: '15551234567' }],
            messages: [
              {
                from: '15551234567',
                id: 'wamid.M',
                timestamp: '1719400000',
                ...msg,
              },
            ],
          },
        },
      ],
    },
  ],
});

describe('WhatsAppIngestService.ingest', () => {
  it('upserts a text DM with E.164 handle', async () => {
    const d = makeDeps();
    await build(d).ingest(wrap({ type: 'text', text: { body: 'hi' } }));
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: 7,
        workspaceId: 'ws',
        platform: 'whatsapp',
        conversationId: '1010:15551234567',
        text: 'hi',
        fromMe: false,
        authorHandle: '+15551234567',
        authorDisplayName: 'Asad',
      }),
    );
  });

  it('uses the name saved in the Business app over the profile name', async () => {
    const d = makeDeps();
    d.contacts.namesFor.mockResolvedValue(
      new Map([['15551234567', 'Pablo Morales']]),
    );
    await build(d).ingest(wrap({ type: 'text', text: { body: 'hi' } }));
    expect(d.contacts.namesFor).toHaveBeenCalledTimes(1);
    expect(d.contacts.namesFor).toHaveBeenCalledWith(7, ['15551234567']);
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ authorDisplayName: 'Pablo Morales' }),
    );
  });

  it('keeps the profile name for a sender with no saved name, and still stores the message when the lookup fails', async () => {
    const d = makeDeps();
    d.contacts.namesFor.mockRejectedValue(new Error('db down'));
    await build(d).ingest(wrap({ type: 'text', text: { body: 'hi' } }));
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ authorDisplayName: 'Asad' }),
    );
  });

  it('downloads media, rehosts to R2, and upserts attachments', async () => {
    const d = makeDeps();
    await build(d).ingest(
      wrap({
        type: 'image',
        image: { id: 'mid', mime_type: 'image/jpeg', caption: 'look' },
      }),
    );
    expect(d.whatsapp.downloadMedia).toHaveBeenCalledWith('tok', 'mid');
    expect(d.r2.uploadBuffer).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'image',
        workspaceId: 'ws',
        contentType: 'image/jpeg',
      }),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'look',
        attachments: [
          {
            kind: 'image',
            url: 'https://r2/k.jpg',
            contentType: 'image/jpeg',
            name: null,
            size: 1,
          },
        ],
      }),
    );
  });

  it('a document arrives with its file name and the size we stored', async () => {
    const d = makeDeps();
    d.whatsapp.downloadMedia.mockResolvedValue({
      buffer: Buffer.alloc(4096),
      contentType: 'application/pdf',
    });
    await build(d).ingest(
      wrap({
        type: 'document',
        document: {
          id: 'doc1',
          mime_type: 'application/pdf',
          filename: 'invoice.pdf',
        },
      }),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          expect.objectContaining({
            kind: 'file',
            name: 'invoice.pdf',
            size: 4096,
          }),
        ],
      }),
    );
  });

  it('maps a voice note to R2 kind voice', async () => {
    const d = makeDeps();
    d.whatsapp.downloadMedia.mockResolvedValue({
      buffer: Buffer.from([1]),
      contentType: 'audio/ogg',
    });
    await build(d).ingest(
      wrap({
        type: 'audio',
        audio: { id: 'a1', mime_type: 'audio/ogg', voice: true },
      }),
    );
    expect(d.r2.uploadBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'voice' }),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [expect.objectContaining({ kind: 'voice' })],
      }),
    );
  });

  it('falls back to a text note when media rehost fails', async () => {
    const d = makeDeps();
    d.whatsapp.downloadMedia.mockRejectedValue(new Error('boom'));
    await build(d).ingest(
      wrap({ type: 'image', image: { id: 'mid', mime_type: 'image/jpeg' } }),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ text: '[media unavailable]' }),
    );
  });

  it('stores a location with its data on metadata.location', async () => {
    const d = makeDeps();
    await build(d).ingest(
      wrap({
        type: 'location',
        location: { latitude: 1, longitude: 2, name: 'Cafe Uno' },
      }),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledTimes(1);
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Cafe Uno',
        metadata: {
          location: {
            latitude: 1,
            longitude: 2,
            name: 'Cafe Uno',
            address: null,
          },
        },
      }),
    );
  });

  it('stores a contact card on metadata.contact', async () => {
    const d = makeDeps();
    await build(d).ingest(
      wrap({
        type: 'contacts',
        contacts: [
          {
            name: { formatted_name: 'Ana Diaz' },
            phones: [{ phone: '+1 650 555 1234' }],
          },
        ],
      }),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Ana Diaz',
        metadata: {
          contact: { name: 'Ana Diaz', phones: ['+16505551234'], emails: [] },
        },
      }),
    );
  });

  it('a junk location or contact is still stored, as Location / Contact without data', async () => {
    const d = makeDeps();
    await build(d).ingest(
      wrap({ type: 'location', location: { latitude: 1 } }),
    );
    await build(d).ingest(wrap({ type: 'contacts', contacts: [{}] }));
    const [[loc], [con]] = d.inbox.upsertDm.mock.calls as [
      { text: string; metadata?: unknown },
    ][];
    expect(loc.text).toBe('Location');
    expect(loc.metadata).toBeUndefined();
    expect(con.text).toBe('Contact');
    expect(con.metadata).toBeUndefined();
  });

  it('a location keeps the referral next to it', async () => {
    const d = makeDeps();
    await build(d).ingest(
      wrap({
        type: 'location',
        location: { latitude: 1, longitude: 2 },
        referral: { source_id: 'ad1' },
      }),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: {
          referral: { source_id: 'ad1' },
          location: { latitude: 1, longitude: 2, name: null, address: null },
        },
      }),
    );
  });

  it('skips when no channel matches', async () => {
    const d = makeDeps({
      inbox: {
        findChannelByPlatformAccount: jest.fn().mockResolvedValue(undefined),
        upsertDm: jest.fn(),
      },
    });
    await build(d).ingest(wrap({ type: 'text', text: { body: 'hi' } }));
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
  });

  it('runs the edits service once for each messages change', async () => {
    const d = makeDeps();
    await build(d).ingest(wrap({ type: 'text', text: { body: 'hi' } }));
    expect(d.edits.apply).toHaveBeenCalledTimes(1);
    expect(d.edits.apply).toHaveBeenCalledWith(
      expect.objectContaining({ field: 'messages', phoneNumberId: '1010' }),
    );
  });

  it('an edit message never creates a row on the messages field', async () => {
    const d = makeDeps();
    await build(d).ingest(
      wrap({
        type: 'edit',
        edit: {
          original_message_id: 'wamid.ORIG',
          message: { text: { body: 'new' } },
        },
      }),
    );
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
    expect(d.edits.apply).toHaveBeenCalledTimes(1);
  });
});

describe('WhatsAppIngestService.ingest — reply context', () => {
  it('a text reply stores the wamid it answers as its parent', async () => {
    const d = makeDeps();
    await build(d).ingest(
      wrap({
        type: 'text',
        text: { body: 'that one' },
        context: { from: '15550000000', id: 'wamid.PARENT' },
      }),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        platformItemId: 'wamid.M',
        platformParentId: 'wamid.PARENT',
      }),
    );
  });

  it('a media reply keeps its parent, also when the rehost fails', async () => {
    const ok = makeDeps();
    await build(ok).ingest(
      wrap({
        type: 'image',
        image: { id: 'mid', mime_type: 'image/jpeg' },
        context: { id: 'wamid.PARENT' },
      }),
    );
    expect(ok.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ platformParentId: 'wamid.PARENT' }),
    );
    const failed = makeDeps();
    failed.whatsapp.downloadMedia.mockRejectedValue(new Error('boom'));
    await build(failed).ingest(
      wrap({
        type: 'image',
        image: { id: 'mid', mime_type: 'image/jpeg' },
        context: { id: 'wamid.PARENT' },
      }),
    );
    expect(failed.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '[media unavailable]',
        platformParentId: 'wamid.PARENT',
      }),
    );
  });

  it('a message that answers nothing (or is only forwarded) has no parent key', async () => {
    for (const extra of [{}, { context: { forwarded: true } }]) {
      const d = makeDeps();
      await build(d).ingest(
        wrap({ type: 'text', text: { body: 'hi' }, ...extra }),
      );
      expect(
        (d.inbox.upsertDm.mock.calls[0] as unknown[])[0],
      ).not.toHaveProperty('platformParentId');
    }
  });
});

describe('WhatsAppIngestService — reactions', () => {
  it('applies a customer reaction under their wa_id, and stores no row for it', async () => {
    const d = makeDeps();
    await build(d).ingest(
      wrap({
        from: '15551234567',
        id: 'wamid.R',
        timestamp: '1719400000',
        type: 'reaction',
        reaction: { message_id: 'wamid.T', emoji: 'U+1F44D' },
      }),
    );
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
    expect(d.inbox.findChannelByPlatformAccount).toHaveBeenCalledWith(
      'whatsapp',
      '1010',
    );
    expect(d.reactions.applyReaction).toHaveBeenCalledWith({
      channelId: 7,
      targetPlatformItemId: 'wamid.T',
      actorKey: '15551234567',
      emoji: 'U+1F44D',
    });
  });

  it('a removal (no emoji) clears theirs', async () => {
    const d = makeDeps();
    await build(d).ingest(
      wrap({
        from: '15551234567',
        id: 'wamid.R',
        type: 'reaction',
        reaction: { message_id: 'wamid.T' },
      }),
    );
    expect(d.reactions.applyReaction).toHaveBeenCalledWith(
      expect.objectContaining({ actorKey: '15551234567', emoji: null }),
    );
  });

  it('no channel for the number → nothing applied', async () => {
    const d = makeDeps();
    d.inbox.findChannelByPlatformAccount.mockResolvedValue(undefined);
    await build(d).ingest(
      wrap({
        from: '15551234567',
        id: 'wamid.R',
        type: 'reaction',
        reaction: { message_id: 'wamid.T', emoji: '👍' },
      }),
    );
    expect(d.reactions.applyReaction).not.toHaveBeenCalled();
  });
});
