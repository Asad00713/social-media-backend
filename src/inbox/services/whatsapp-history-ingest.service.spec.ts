/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- reads of untyped jest mock calls and webhook fixtures */
import { WhatsAppHistoryIngestService } from './whatsapp-history-ingest.service';

// Pure mocks: no database, no network. Both fetches are stubbed so a stray
// call fails loudly.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const REAL_FETCH = global.fetch;
let fetchSpy: jest.Mock;
beforeEach(() => {
  mockUndiciCalls.n = 0;
  fetchSpy = jest.fn().mockRejectedValue(new Error('fetch is stubbed'));
  global.fetch = fetchSpy as never;
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(mockUndiciCalls.n).toBe(0);
  global.fetch = REAL_FETCH;
});

const PNID = '106540352242922';
const BIZ = '15550783881';
const CUSTOMER = '16505551234';
const channel = {
  id: 7,
  workspaceId: 'ws',
  platformAccountId: PNID,
  accountName: 'Cafe Uno',
};

const metadata = { display_phone_number: BIZ, phone_number_id: PNID };

const delivery = (value: Record<string, unknown>) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: '102290129340398',
      changes: [
        {
          field: 'history',
          value: { messaging_product: 'whatsapp', ...value },
        },
      ],
    },
  ],
});

/** meta-spec section 3 chunk, verbatim shape. */
const chunk = (
  meta: { phase: number; chunk_order: number; progress: number } = {
    phase: 0,
    chunk_order: 1,
    progress: 55,
  },
) => ({
  metadata: meta,
  threads: [
    {
      id: CUSTOMER,
      context: { wa_id: CUSTOMER, user_id: '<BSUID>', username: '<USERNAME>' },
      messages: [
        {
          from: BIZ,
          id: 'wamid.A',
          timestamp: '1739230955',
          type: 'text',
          text: { body: "Here's the info you requested!" },
          history_context: { status: 'read' },
        },
        {
          from: BIZ,
          id: 'wamid.B',
          timestamp: '1739230970',
          type: 'media_placeholder',
          history_context: { status: 'played' },
        },
        {
          from: CUSTOMER,
          from_user_id: '<BSUID>',
          id: 'wamid.C',
          timestamp: '1739230970',
          type: 'text',
          text: { body: 'Thanks!' },
          history_context: { status: 'read' },
        },
      ],
    },
  ],
});

const chunkDelivery = (meta?: Parameters<typeof chunk>[0]) =>
  delivery({ metadata, history: [chunk(meta)] });

/** A chunk whose only message is an image (kind `media`, not a placeholder). */
const mediaChunkDelivery = (type: 'image' | 'audio' = 'image') =>
  delivery({
    metadata,
    history: [
      {
        metadata: { phase: 1, chunk_order: 2, progress: 80 },
        threads: [
          {
            id: CUSTOMER,
            context: { wa_id: CUSTOMER },
            messages: [
              {
                from: CUSTOMER,
                id: 'wamid.M',
                timestamp: '1739230999',
                type,
                [type]: { id: 'mid-M', mime_type: 'image/jpeg', caption: 'hi' },
                history_context: { status: 'delivered' },
              },
            ],
          },
        ],
      },
    ],
  });

const declinedDelivery = (code = 2593109) =>
  delivery({
    metadata,
    history: [
      {
        errors: [
          {
            code,
            title: 'History sync is turned off',
            message: 'History sync is turned off',
          },
        ],
      },
    ],
  });

const mediaFollowUp = (over: Record<string, unknown> = {}) =>
  delivery({
    metadata,
    message_echoes: [
      {
        from: BIZ,
        to: CUSTOMER,
        id: 'wamid.B',
        timestamp: '1738796547',
        type: 'image',
        image: {
          caption: 'Black Prince echeveria',
          mime_type: 'image/jpeg',
          id: '24230790383178626',
        },
        ...over,
      },
    ],
  });

function make(found: unknown = channel) {
  const inbox = {
    findChannelByPlatformAccount: jest.fn().mockResolvedValue(found),
    importDms: jest.fn().mockResolvedValue({ inserted: 3, threadKeys: [] }),
    attachImportedMedia: jest.fn().mockResolvedValue(true),
    // The path that notifies. History must never reach it.
    upsertDm: jest.fn(),
  };
  const rehost = {
    rehost: jest.fn().mockResolvedValue({
      kind: 'image',
      url: 'https://r2/hist.jpg',
      contentType: 'image/jpeg',
      name: null,
      size: 10,
    }),
  };
  const contacts = {
    namesFor: jest.fn().mockResolvedValue(new Map<string, string>()),
  };
  const state = {
    recordHistoryProgress: jest.fn().mockResolvedValue(undefined),
    markHistoryDeclined: jest.fn().mockResolvedValue(undefined),
    recordHistoryError: jest.fn().mockResolvedValue(undefined),
  };
  const svc = new WhatsAppHistoryIngestService(
    inbox as never,
    rehost as never,
    contacts as never,
    state as never,
  );
  return { svc, inbox, rehost, contacts, state };
}

describe('WhatsAppHistoryIngestService', () => {
  it('imports the meta-spec chunk, then records progress, and never notifies', async () => {
    const d = make();
    await d.svc.ingest(chunkDelivery());

    expect(d.inbox.findChannelByPlatformAccount).toHaveBeenCalledWith(
      'whatsapp',
      PNID,
    );
    expect(d.inbox.importDms).toHaveBeenCalledTimes(1);
    const [ws, channelId, rows] = d.inbox.importDms.mock.calls[0];
    expect(ws).toBe('ws');
    expect(channelId).toBe(7);
    expect(rows).toHaveLength(3);

    const [a, b, c] = rows;
    expect(a).toEqual({
      conversationId: `${PNID}:${CUSTOMER}`,
      platformItemId: 'wamid.A',
      fromMe: true,
      authorPlatformId: PNID,
      authorHandle: 'Cafe Uno',
      authorDisplayName: 'Cafe Uno',
      text: "Here's the info you requested!",
      platformCreatedAt: new Date(1739230955 * 1000),
      metadata: { history: { phase: 0, status: 'read' } },
    });
    expect(b).toMatchObject({
      platformItemId: 'wamid.B',
      fromMe: true,
      text: '',
      metadata: {
        history: { phase: 0, status: 'played' },
        mediaPlaceholder: { kind: null },
      },
    });
    expect(c).toMatchObject({
      platformItemId: 'wamid.C',
      fromMe: false,
      conversationId: '106540352242922:16505551234',
      authorPlatformId: CUSTOMER,
      authorHandle: `+${CUSTOMER}`,
      authorDisplayName: `+${CUSTOMER}`,
      text: 'Thanks!',
    });

    expect(d.state.recordHistoryProgress).toHaveBeenCalledTimes(1);
    expect(d.state.recordHistoryProgress).toHaveBeenCalledWith(7, {
      phase: 0,
      progress: 55,
    });
    // Review focus 1: the path that notifies is never taken.
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
  });

  it('imports a location and a contact with their data on metadata', async () => {
    const d = make();
    const message = (id: string, extra: Record<string, unknown>) => ({
      from: CUSTOMER,
      id,
      timestamp: '1739230955',
      history_context: { status: 'read' },
      ...extra,
    });
    await d.svc.ingest(
      delivery({
        metadata,
        history: [
          {
            metadata: { phase: 0, chunk_order: 1, progress: 10 },
            threads: [
              {
                id: CUSTOMER,
                context: { wa_id: CUSTOMER },
                messages: [
                  message('wamid.L', {
                    type: 'location',
                    location: { latitude: 9, longitude: 8, name: 'Depot' },
                  }),
                  message('wamid.C', {
                    type: 'contacts',
                    contacts: [
                      {
                        name: { formatted_name: 'Ana' },
                        phones: [{ phone: '+34 600 111 222' }],
                      },
                    ],
                  }),
                  message('wamid.J', { type: 'contacts', contacts: [{}] }),
                ],
              },
            ],
          },
        ],
      }),
    );
    const [loc, con, junk] = d.inbox.importDms.mock.calls[0][2];
    expect(loc).toMatchObject({
      platformItemId: 'wamid.L',
      text: 'Depot',
      metadata: {
        history: { phase: 0, status: 'read' },
        location: { latitude: 9, longitude: 8, name: 'Depot', address: null },
      },
    });
    expect(con).toMatchObject({
      platformItemId: 'wamid.C',
      text: 'Ana',
      metadata: {
        contact: { name: 'Ana', phones: ['+34600111222'], emails: [] },
      },
    });
    expect(junk.text).toBe('Contact');
    expect(junk.metadata).toEqual({ history: { phase: 0, status: 'read' } });
  });

  it('records progress only after the rows are stored', async () => {
    const d = make();
    const order: string[] = [];
    d.inbox.importDms.mockImplementation(() => {
      order.push('import');
      return Promise.resolve({ inserted: 3, threadKeys: [] });
    });
    d.state.recordHistoryProgress.mockImplementation(() => {
      order.push('progress');
      return Promise.resolve();
    });
    await d.svc.ingest(chunkDelivery());
    expect(order).toEqual(['import', 'progress']);
  });

  it('a failed write records no progress and the error propagates (the job retries)', async () => {
    const d = make();
    d.inbox.importDms.mockRejectedValue(new Error('db down'));
    await expect(d.svc.ingest(chunkDelivery())).rejects.toThrow('db down');
    expect(d.state.recordHistoryProgress).not.toHaveBeenCalled();
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
  });

  it('imports chunks that arrive out of order and reports each progress as sent', async () => {
    const d = make();
    await d.svc.ingest(
      chunkDelivery({ phase: 0, chunk_order: 2, progress: 80 }),
    );
    await d.svc.ingest(
      chunkDelivery({ phase: 0, chunk_order: 1, progress: 40 }),
    );
    expect(d.inbox.importDms).toHaveBeenCalledTimes(2);
    // The repository keeps the higher value (GREATEST), so the late chunk
    // cannot move progress backwards.
    expect(d.state.recordHistoryProgress.mock.calls).toEqual([
      [7, { phase: 0, progress: 80 }],
      [7, { phase: 0, progress: 40 }],
    ]);
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
  });

  it('uses the saved Business-app name for a customer, never for the business', async () => {
    const d = make();
    d.contacts.namesFor.mockResolvedValue(
      new Map([[CUSTOMER, 'Pablo Morales']]),
    );
    await d.svc.ingest(chunkDelivery());
    expect(d.contacts.namesFor).toHaveBeenCalledWith(7, [CUSTOMER]);
    const rows = d.inbox.importDms.mock.calls[0][2];
    expect(rows[2]).toMatchObject({
      authorDisplayName: 'Pablo Morales',
      authorHandle: `+${CUSTOMER}`,
    });
    expect(rows[0].authorDisplayName).toBe('Cafe Uno');
  });

  it('keys an inbound BSUID-only thread on the BSUID', async () => {
    const d = make();
    const c = chunk();
    (c.threads[0] as any).id = 'US.13491208655302741918';
    (c.threads[0] as any).context = { user_id: 'US.13491208655302741918' };
    await d.svc.ingest(delivery({ metadata, history: [c] }));
    const rows = d.inbox.importDms.mock.calls[0][2];
    const inbound = rows.find((r: any) => !r.fromMe);
    expect(inbound).toMatchObject({
      conversationId: `${PNID}:US.13491208655302741918`,
      authorPlatformId: 'US.13491208655302741918',
      authorHandle: 'US.13491208655302741918',
    });
  });

  it('imports nothing and still records progress for a chunk with no messages', async () => {
    const d = make();
    await d.svc.ingest(
      delivery({
        metadata,
        history: [{ metadata: { phase: 2, chunk_order: 1, progress: 100 } }],
      }),
    );
    expect(d.inbox.importDms).not.toHaveBeenCalled();
    expect(d.state.recordHistoryProgress).toHaveBeenCalledWith(7, {
      phase: 2,
      progress: 100,
    });
  });

  it('marks history declined and imports nothing', async () => {
    const d = make();
    await d.svc.ingest(declinedDelivery());
    expect(d.state.markHistoryDeclined).toHaveBeenCalledWith(7);
    expect(d.state.recordHistoryError).not.toHaveBeenCalled();
    expect(d.inbox.importDms).not.toHaveBeenCalled();
    expect(d.state.recordHistoryProgress).not.toHaveBeenCalled();
  });

  it('records any other error code as an error', async () => {
    const d = make();
    await d.svc.ingest(declinedDelivery(131000));
    expect(d.state.recordHistoryError).toHaveBeenCalledWith(7, {
      code: 131000,
      message: 'History sync is turned off',
    });
    expect(d.state.markHistoryDeclined).not.toHaveBeenCalled();
    expect(d.inbox.importDms).not.toHaveBeenCalled();
  });

  it('warns and does nothing when no channel owns the number', async () => {
    const d = make(null);
    await d.svc.ingest(chunkDelivery());
    expect(d.inbox.importDms).not.toHaveBeenCalled();
    expect(d.state.recordHistoryProgress).not.toHaveBeenCalled();
    expect(d.state.markHistoryDeclined).not.toHaveBeenCalled();
  });

  it('ignores a change that is not history', async () => {
    const d = make();
    await d.svc.ingest({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '1',
          changes: [
            {
              field: 'smb_message_echoes',
              value: { metadata, message_echoes: [] },
            },
          ],
        },
      ],
    });
    expect(d.inbox.findChannelByPlatformAccount).not.toHaveBeenCalled();
    expect(d.inbox.importDms).not.toHaveBeenCalled();
  });

  describe('media follow-up', () => {
    it('rehosts and attaches to the imported placeholder row', async () => {
      const d = make();
      await d.svc.ingest(mediaFollowUp());

      expect(d.rehost.rehost).toHaveBeenCalledWith(
        channel,
        expect.objectContaining({
          mediaId: '24230790383178626',
          kind: 'image',
        }),
      );
      expect(d.inbox.attachImportedMedia).toHaveBeenCalledTimes(1);
      expect(d.inbox.attachImportedMedia).toHaveBeenCalledWith({
        workspaceId: 'ws',
        channelId: 7,
        platformItemId: 'wamid.B',
        kind: 'image',
        attachment: {
          kind: 'image',
          url: 'https://r2/hist.jpg',
          contentType: 'image/jpeg',
          name: null,
          size: 10,
        },
        caption: 'Black Prince echeveria',
      });
      expect(d.inbox.importDms).not.toHaveBeenCalled();
      expect(d.state.recordHistoryProgress).not.toHaveBeenCalled();
      expect(d.inbox.upsertDm).not.toHaveBeenCalled();
    });

    it('imports the row with the file when no imported row exists yet', async () => {
      const d = make();
      d.inbox.attachImportedMedia.mockResolvedValue(false);
      await d.svc.ingest(mediaFollowUp());

      expect(d.inbox.importDms).toHaveBeenCalledTimes(1);
      const [ws, channelId, rows] = d.inbox.importDms.mock.calls[0];
      expect(ws).toBe('ws');
      expect(channelId).toBe(7);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        conversationId: `${PNID}:${CUSTOMER}`,
        platformItemId: 'wamid.B',
        fromMe: true,
        authorPlatformId: PNID,
        text: 'Black Prince echeveria',
        attachments: [
          {
            kind: 'image',
            url: 'https://r2/hist.jpg',
            contentType: 'image/jpeg',
            name: null,
            size: 10,
          },
        ],
      });
      expect(rows[0].metadata.mediaPlaceholder).toBeUndefined();
      expect(d.inbox.upsertDm).not.toHaveBeenCalled();
    });

    it('a document keeps its file name and the size we stored, on both paths', async () => {
      const d = make();
      d.rehost.rehost.mockResolvedValue({
        kind: 'file',
        url: 'https://r2/menu.pdf',
        contentType: 'application/pdf',
        name: 'menu.pdf',
        size: 2048,
      });
      const doc = {
        type: 'document',
        image: undefined,
        document: { id: 'doc-1', filename: 'menu.pdf' },
      };
      const expected = {
        kind: 'file',
        url: 'https://r2/menu.pdf',
        contentType: 'application/pdf',
        name: 'menu.pdf',
        size: 2048,
      };

      await d.svc.ingest(mediaFollowUp(doc));
      expect(d.inbox.attachImportedMedia).toHaveBeenCalledWith(
        expect.objectContaining({ attachment: expected }),
      );

      d.inbox.attachImportedMedia.mockResolvedValue(false);
      await d.svc.ingest(mediaFollowUp(doc));
      const rows = d.inbox.importDms.mock.calls[0][2];
      expect(rows[0].attachments).toEqual([expected]);
    });

    it('a rehost failure marks the placeholder with the kind', async () => {
      const d = make();
      d.rehost.rehost.mockRejectedValue(new Error('expired'));
      await d.svc.ingest(mediaFollowUp());

      expect(d.inbox.attachImportedMedia).toHaveBeenCalledWith({
        workspaceId: 'ws',
        channelId: 7,
        platformItemId: 'wamid.B',
        attachment: null,
        kind: 'image',
      });
      expect(d.inbox.importDms).not.toHaveBeenCalled();
    });

    it('a rehost failure with no imported row imports it with the placeholder kind', async () => {
      const d = make();
      d.rehost.rehost.mockRejectedValue(new Error('expired'));
      d.inbox.attachImportedMedia.mockResolvedValue(false);
      await d.svc.ingest(mediaFollowUp());

      expect(d.inbox.importDms).toHaveBeenCalledTimes(1);
      const row = d.inbox.importDms.mock.calls[0][2][0];
      expect(row.platformItemId).toBe('wamid.B');
      expect(row.metadata.mediaPlaceholder).toEqual({ kind: 'image' });
      expect(row.attachments).toBeUndefined();
      expect(d.inbox.upsertDm).not.toHaveBeenCalled();
    });

    it('stores a customer follow-up as inbound with the saved name', async () => {
      const d = make();
      d.inbox.attachImportedMedia.mockResolvedValue(false);
      d.contacts.namesFor.mockResolvedValue(
        new Map([[CUSTOMER, 'Pablo Morales']]),
      );
      await d.svc.ingest(mediaFollowUp({ from: CUSTOMER, to: BIZ }));
      const row = d.inbox.importDms.mock.calls[0][2][0];
      expect(row).toMatchObject({
        fromMe: false,
        authorPlatformId: CUSTOMER,
        authorDisplayName: 'Pablo Morales',
      });
    });

    it('maps a voice note to the audio placeholder kind, keeping the file kind', async () => {
      const d = make();
      d.rehost.rehost.mockResolvedValue({
        kind: 'voice',
        url: 'https://r2/note.ogg',
        contentType: 'audio/ogg',
      });
      await d.svc.ingest(
        mediaFollowUp({
          type: 'audio',
          image: undefined,
          audio: { id: 'a1', mime_type: 'audio/ogg', voice: true },
        }),
      );
      const arg = d.inbox.attachImportedMedia.mock.calls[0][0];
      expect(arg.kind).toBe('audio');
      expect(arg.attachment.kind).toBe('voice');
    });

    it('the voice kind also maps to audio when the rehost fails', async () => {
      const d = make();
      d.rehost.rehost.mockRejectedValue(new Error('expired'));
      await d.svc.ingest(
        mediaFollowUp({
          type: 'audio',
          image: undefined,
          audio: { id: 'a1', mime_type: 'audio/ogg', voice: true },
        }),
      );
      expect(d.inbox.attachImportedMedia).toHaveBeenCalledWith(
        expect.objectContaining({ attachment: null, kind: 'audio' }),
      );
    });
  });

  describe('a chunk message that carries media', () => {
    it('is imported with its kind as placeholder, then attached', async () => {
      const d = make();
      await d.svc.ingest(mediaChunkDelivery());

      const rows = d.inbox.importDms.mock.calls[0][2];
      expect(rows[0]).toMatchObject({
        platformItemId: 'wamid.M',
        fromMe: false,
        text: 'hi',
        metadata: {
          history: { phase: 1, status: 'delivered' },
          mediaPlaceholder: { kind: 'image' },
        },
      });
      expect(d.rehost.rehost).toHaveBeenCalledTimes(1);
      expect(d.inbox.attachImportedMedia).toHaveBeenCalledWith(
        expect.objectContaining({
          platformItemId: 'wamid.M',
          kind: 'image',
          attachment: expect.objectContaining({ url: 'https://r2/hist.jpg' }),
        }),
      );
      expect(d.state.recordHistoryProgress).toHaveBeenCalledWith(7, {
        phase: 1,
        progress: 80,
      });
      expect(d.inbox.upsertDm).not.toHaveBeenCalled();
    });

    it('stores a voice note with the audio placeholder kind, never voice', async () => {
      const d = make();
      const payload = mediaChunkDelivery('audio');
      const msg = (payload.entry[0].changes[0].value as any).history[0]
        .threads[0].messages[0];
      msg.audio.voice = true;
      await d.svc.ingest(payload);
      const rows = d.inbox.importDms.mock.calls[0][2];
      expect(rows[0].metadata.mediaPlaceholder).toEqual({ kind: 'audio' });
    });

    it('a rehost failure leaves the placeholder, and progress is already recorded', async () => {
      const d = make();
      d.rehost.rehost.mockRejectedValue(new Error('expired'));
      await d.svc.ingest(mediaChunkDelivery());
      expect(d.inbox.attachImportedMedia).toHaveBeenCalledWith(
        expect.objectContaining({ attachment: null, kind: 'image' }),
      );
      expect(d.inbox.importDms).toHaveBeenCalledTimes(1);
      expect(d.state.recordHistoryProgress).toHaveBeenCalledTimes(1);
    });
  });
});

describe('WhatsAppHistoryIngestService — reply context', () => {
  it('a chunk message that answers another keeps the parent wamid; the rest carry no key', async () => {
    const d = make();
    const payload = chunkDelivery();
    const msgs = (payload.entry[0].changes[0].value as any).history[0]
      .threads[0].messages;
    msgs[2].context = { from: BIZ, id: 'wamid.A' };
    msgs[1].context = { forwarded: true };
    await d.svc.ingest(payload);
    const [a, b, c] = d.inbox.importDms.mock.calls[0][2];
    expect(c.platformParentId).toBe('wamid.A');
    expect(a).not.toHaveProperty('platformParentId');
    expect(b).not.toHaveProperty('platformParentId');
  });

  it('a media follow-up imported with its file keeps the parent', async () => {
    const d = make();
    d.inbox.attachImportedMedia.mockResolvedValue(false);
    await d.svc.ingest(mediaFollowUp({ context: { id: 'wamid.C' } }));
    const rows = d.inbox.importDms.mock.calls[0][2];
    expect(rows[0]).toMatchObject({
      platformItemId: 'wamid.B',
      platformParentId: 'wamid.C',
    });
  });
});
