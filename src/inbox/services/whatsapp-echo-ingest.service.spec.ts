import { WhatsAppEchoIngestService } from './whatsapp-echo-ingest.service';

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
const WAMID = 'wamid.HBgLMTY0NjcwNDM1OTUVAgARGBIyNDlBOEI5QUQ4NDc0N0FCNjMA';
const channel = {
  id: 7,
  workspaceId: 'ws',
  platformAccountId: PNID,
  accountName: 'Cafe Uno',
};

const delivery = (echoes: unknown[], extra: Record<string, unknown> = {}) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: '102290129340398',
      changes: [
        {
          field: 'smb_message_echoes',
          value: {
            messaging_product: 'whatsapp',
            metadata: {
              display_phone_number: '15550783881',
              phone_number_id: PNID,
            },
            message_echoes: echoes,
            ...extra,
          },
        },
      ],
    },
  ],
});

const textEcho = (over: Record<string, unknown> = {}) => ({
  from: '15550783881',
  to: '16505551234',
  id: WAMID,
  timestamp: '1700255121',
  type: 'text',
  text: { body: 'Here is the info' },
  ...over,
});

function make(found: unknown = channel) {
  const inbox = {
    findChannelByPlatformAccount: jest.fn().mockResolvedValue(found),
    upsertDm: jest.fn().mockResolvedValue({ id: 'row' }),
    editDmByPlatformItemId: jest.fn(),
    softDeleteDmByPlatformItemId: jest.fn(),
  };
  const rehost = {
    rehost: jest.fn().mockResolvedValue({
      kind: 'image',
      url: 'https://r2/echo.jpg',
      contentType: 'image/jpeg',
      name: null,
      size: 10,
    }),
  };
  const edits = { apply: jest.fn().mockResolvedValue(undefined) };
  const reactions = { applyReaction: jest.fn().mockResolvedValue(true) };
  const svc = new WhatsAppEchoIngestService(
    inbox as any,
    rehost as any,
    edits as any,
    reactions as any,
  );
  return { inbox, rehost, edits, reactions, svc };
}

/** Review focus 2: nothing the echo service writes is ever inbound or teammate-authored. */
function expectAllOutbound(inbox: { upsertDm: jest.Mock }) {
  for (const [arg] of inbox.upsertDm.mock.calls) {
    expect(arg.fromMe).toBe(true);
    expect(arg.authoredByUserId).toBeNull();
  }
}

describe('WhatsAppEchoIngestService.ingest', () => {
  it('stores a phone-app message as outbound, authored by the channel', async () => {
    const d = make();
    await d.svc.ingest(delivery([textEcho()]));
    expect(d.inbox.findChannelByPlatformAccount).toHaveBeenCalledWith(
      'whatsapp',
      PNID,
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledTimes(1);
    expect(d.inbox.upsertDm).toHaveBeenCalledWith({
      workspaceId: 'ws',
      channelId: 7,
      platform: 'whatsapp',
      conversationId: `${PNID}:16505551234`,
      platformItemId: WAMID,
      authorPlatformId: PNID,
      authorHandle: 'Cafe Uno',
      authorDisplayName: 'Cafe Uno',
      fromMe: true,
      authoredByUserId: null,
      platformCreatedAt: new Date(1700255121 * 1000),
      text: 'Here is the info',
      metadata: { echo: true },
    });
    expectAllOutbound(d.inbox);
  });

  it('keys the thread on to_user_id when the phone number is hidden', async () => {
    const d = make();
    await d.svc.ingest(
      delivery([textEcho({ to: undefined, to_user_id: 'US.7' })]),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: `${PNID}:US.7` }),
    );
    expectAllOutbound(d.inbox);
  });

  it('rehosts echoed media and attaches the R2 url', async () => {
    const d = make();
    await d.svc.ingest(
      delivery([
        textEcho({
          type: 'image',
          text: undefined,
          image: { id: 'mid1', mime_type: 'image/jpeg', caption: 'look' },
        }),
      ]),
    );
    expect(d.rehost.rehost).toHaveBeenCalledWith(
      channel,
      expect.objectContaining({ mediaId: 'mid1', kind: 'image' }),
    );
    const arg = d.inbox.upsertDm.mock.calls[0][0];
    expect(arg.text).toBe('look');
    expect(arg.attachments[0].url).toBe('https://r2/echo.jpg');
    const [stored] = (arg as { attachments: object[] }).attachments;
    expect(stored).toMatchObject({ name: null, size: 10 });
    expectAllOutbound(d.inbox);
  });

  it('a document echo keeps its file name and the size we stored', async () => {
    const d = make();
    d.rehost.rehost.mockResolvedValue({
      kind: 'file',
      url: 'https://r2/menu.pdf',
      contentType: 'application/pdf',
      name: 'menu.pdf',
      size: 2048,
    });
    await d.svc.ingest(
      delivery([
        textEcho({
          type: 'document',
          text: undefined,
          document: { id: 'd1', filename: 'menu.pdf' },
        }),
      ]),
    );
    const [[stored]] = d.inbox.upsertDm.mock.calls as [[object]];
    expect(stored).toHaveProperty('attachments', [
      {
        kind: 'file',
        url: 'https://r2/menu.pdf',
        contentType: 'application/pdf',
        name: 'menu.pdf',
        size: 2048,
      },
    ]);
    expectAllOutbound(d.inbox);
  });

  it('a media echo whose rehost fails is still stored as outbound', async () => {
    const d = make();
    d.rehost.rehost.mockRejectedValue(new Error('boom'));
    await d.svc.ingest(
      delivery([
        textEcho({
          type: 'image',
          text: undefined,
          image: { id: 'mid1', mime_type: 'image/jpeg' },
        }),
      ]),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledTimes(1);
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ text: '[media unavailable]', fromMe: true }),
    );
    expect(d.inbox.upsertDm.mock.calls[0][0].attachments).toBeUndefined();
    expectAllOutbound(d.inbox);
  });

  it('keeps the caption when the rehost of a captioned media echo fails', async () => {
    const d = make();
    d.rehost.rehost.mockRejectedValue(new Error('boom'));
    await d.svc.ingest(
      delivery([
        textEcho({
          type: 'video',
          text: undefined,
          video: { id: 'v1', caption: 'tour' },
        }),
      ]),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'tour' }),
    );
    expectAllOutbound(d.inbox);
  });

  it('stores a location echo without coordinates as Location, without data', async () => {
    const d = make();
    await d.svc.ingest(
      delivery([textEcho({ type: 'location', text: undefined, location: {} })]),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Location',
        fromMe: true,
        metadata: { echo: true },
      }),
    );
    expectAllOutbound(d.inbox);
  });

  it('stores a location echo and a contact echo with their data', async () => {
    const d = make();
    await d.svc.ingest(
      delivery([
        textEcho({
          id: 'wamid.L',
          type: 'location',
          text: undefined,
          location: { latitude: 3, longitude: 4, address: '1 Main St' },
        }),
        textEcho({
          id: 'wamid.C',
          type: 'contacts',
          text: undefined,
          contacts: [{ name: { formatted_name: 'Front desk' } }],
        }),
      ]),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        platformItemId: 'wamid.L',
        text: '1 Main St',
        metadata: {
          echo: true,
          location: {
            latitude: 3,
            longitude: 4,
            name: null,
            address: '1 Main St',
          },
        },
      }),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        platformItemId: 'wamid.C',
        text: 'Front desk',
        metadata: {
          echo: true,
          contact: { name: 'Front desk', phones: [], emails: [] },
        },
      }),
    );
    expectAllOutbound(d.inbox);
  });

  it('every row of a multi-echo delivery is outbound', async () => {
    const d = make();
    await d.svc.ingest(
      delivery([
        textEcho({ id: 'wamid.A' }),
        textEcho({ id: 'wamid.B', to: '34600111222' }),
        textEcho({ id: 'wamid.C', to: undefined, to_user_id: 'US.9' }),
      ]),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledTimes(3);
    expectAllOutbound(d.inbox);
  });

  it('a revoke echo deletes the original and creates no row', async () => {
    const d = make();
    await d.svc.ingest(
      delivery([
        {
          from: '15550783881',
          to: '16505551234',
          id: 'wamid.REV',
          timestamp: '1700255122',
          type: 'revoke',
          revoke: { original_message_id: 'wamid.ORIG' },
        },
      ]),
    );
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
    // The edits service owns the delete: it is handed this very change.
    expect(d.edits.apply).toHaveBeenCalledTimes(1);
    expect(d.edits.apply).toHaveBeenCalledWith(
      expect.objectContaining({ field: 'smb_message_echoes' }),
    );
  });

  it('an edit echo creates no row', async () => {
    const d = make();
    await d.svc.ingest(
      delivery([
        {
          from: '15550783881',
          to: '16505551234',
          id: 'wamid.EDIT',
          timestamp: '1700255122',
          type: 'edit',
          edit: {
            original_message_id: 'wamid.ORIG',
            message: { text: { body: 'new' } },
          },
        },
      ]),
    );
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
    expect(d.edits.apply).toHaveBeenCalledTimes(1);
  });

  it('an unknown phone_number_id writes nothing and applies no edits', async () => {
    const d = make(null);
    await d.svc.ingest(delivery([textEcho()]));
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
    expect(d.edits.apply).not.toHaveBeenCalled();
  });

  it('ignores changes of other fields', async () => {
    const d = make();
    const body = delivery([textEcho()]);
    body.entry[0].changes[0].field = 'messages';
    await d.svc.ingest(body);
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
    expect(d.edits.apply).not.toHaveBeenCalled();
  });

  it('survives a payload that is not a WhatsApp delivery', async () => {
    const d = make();
    await expect(d.svc.ingest(null)).resolves.toBeUndefined();
    await expect(d.svc.ingest({ object: 'page' })).resolves.toBeUndefined();
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
  });
});

describe('WhatsAppEchoIngestService.ingest — reply context', () => {
  it('a phone-app reply stores the wamid it answers as its parent', async () => {
    const d = make();
    await d.svc.ingest(
      delivery([textEcho({ context: { id: 'wamid.CUSTOMER' } })]),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        platformItemId: WAMID,
        platformParentId: 'wamid.CUSTOMER',
        fromMe: true,
      }),
    );
  });

  it('a media echo reply keeps its parent', async () => {
    const d = make();
    await d.svc.ingest(
      delivery([
        textEcho({
          type: 'image',
          text: undefined,
          image: { id: 'mid1', mime_type: 'image/jpeg' },
          context: { id: 'wamid.CUSTOMER' },
        }),
      ]),
    );
    expect(d.inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ platformParentId: 'wamid.CUSTOMER' }),
    );
  });

  it('an echo that answers nothing has no parent key', async () => {
    const d = make();
    await d.svc.ingest(delivery([textEcho()]));
    expect((d.inbox.upsertDm.mock.calls[0] as unknown[])[0]).not.toHaveProperty(
      'platformParentId',
    );
  });
});

describe('WhatsAppEchoIngestService — reactions', () => {
  it('a reaction the business made in the app is ours (actor "me"), never a row', async () => {
    const d = make();
    await d.svc.ingest(
      delivery([
        textEcho({
          type: 'reaction',
          text: undefined,
          reaction: { message_id: 'wamid.T', emoji: '🙏' },
        }),
        textEcho({
          id: 'wamid.E2',
          type: 'reaction',
          text: undefined,
          reaction: { message_id: 'wamid.T2' },
        }),
      ]),
    );
    expect(d.inbox.upsertDm).not.toHaveBeenCalled();
    expect(d.reactions.applyReaction.mock.calls).toEqual([
      [
        {
          channelId: 7,
          targetPlatformItemId: 'wamid.T',
          actorKey: 'me',
          emoji: '🙏',
        },
      ],
      [
        {
          channelId: 7,
          targetPlatformItemId: 'wamid.T2',
          actorKey: 'me',
          emoji: null,
        },
      ],
    ]);
  });
});
