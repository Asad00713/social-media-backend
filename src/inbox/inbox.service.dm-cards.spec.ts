// sendDm with a contact card, a location, or files over a platform's limit:
// every refusal happens before the adapter is called, and a delivered card
// is stored with its text and `metadata.contact` / `metadata.location`.
import { BadRequestException } from '@nestjs/common';

const script = {
  channel: {} as Record<string, unknown>,
  parent: null as Record<string, unknown> | null,
};

function chain(result: () => unknown) {
  const c: unknown = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown) => res(result());
        }
        return () => c;
      },
    },
  );
  return c;
}

jest.mock('../drizzle/db', () => ({
  db: {
    // The DM window query: the customer wrote a minute ago.
    select: jest.fn(() => chain(() => [{ at: new Date(Date.now() - 60_000) }])),
    update: jest.fn(() => chain(() => [])),
    query: {
      inboxItems: { findFirst: jest.fn(() => Promise.resolve(script.parent)) },
      socialMediaChannels: {
        findFirst: jest.fn(() => Promise.resolve(script.channel)),
      },
      users: { findFirst: jest.fn(() => Promise.resolve(null)) },
    },
  },
}));

import { InboxService } from './inbox.service';
import { FakeSendLockRedis } from './testing/fake-send-lock-redis';
import { SendLockService } from './conversations/services/send-lock.service';
import type { ContactCard, SharedLocation } from './lib/dm-card';

const WS = 'ws-1';
const USER = 'u1';
const CH = 7;
const AT = new Date('2026-12-21T10:00:00.000Z');
const CONTACT: ContactCard = {
  name: 'Sara Khan',
  phones: ['+92 300 1234567'],
  emails: [],
};
const PLACE: SharedLocation = {
  latitude: 24.86,
  longitude: 67.0,
  name: null,
  address: 'Shahrah-e-Faisal, Karachi',
};
const PHOTO_6MB = {
  kind: 'image' as const,
  url: 'https://pub.r2.dev/inbox/images/a.jpg',
  contentType: 'image/jpeg',
  name: 'a.jpg',
  size: 6_000_000,
};

interface Internals {
  assertWorkspaceAccess(): Promise<void>;
  resolveChannel: jest.Mock;
  loadMyDmIdentity(): Promise<unknown>;
  loadSelfAuthor(): Promise<unknown>;
  emitCounts(): void;
  dmItemToDto(): unknown;
  stampAuthor(): Promise<void>;
  syncAfterAction(): Promise<void>;
  upsertDm: jest.Mock;
}

/** Our R2: a URL under `https://pub.r2.dev/<prefix>/` is one of our uploads. */
const R2_PREFIX: Record<string, string> = {
  image: 'inbox/images',
  voice: 'inbox/voice',
  audio: 'inbox/audio',
  video: 'inbox/videos',
  file: 'inbox/files',
};
const fakeR2 = {
  isOwnPublicUrl: jest.fn(
    (url: string, kind: string, workspaceId?: string) =>
      workspaceId === WS &&
      R2_PREFIX[kind] !== undefined &&
      url.startsWith(`https://pub.r2.dev/${R2_PREFIX[kind]}/`),
  ),
};

function build(withCard = true) {
  const created = (text: string) => ({
    conversationId: 'conv',
    platformItemId: 'wamid.C',
    text,
    platformCreatedAt: AT,
  });
  const adapter: Record<string, jest.Mock> = {
    sendDm: jest.fn(() => Promise.resolve(created('hi'))),
    sendDmWithAttachments: jest.fn(() => Promise.resolve(created(''))),
    getReplyWindowState: jest.fn(() => Promise.resolve({ canReply: true })),
  };
  if (withCard) {
    adapter.sendDmCard = jest.fn((_c, _id, card: Record<string, unknown>) =>
      Promise.resolve(
        created(
          'contact' in card
            ? (card.contact as ContactCard).name
            : ((card.location as SharedLocation).name ??
                (card.location as SharedLocation).address ??
                'Location'),
        ),
      ),
    );
  }
  const dispatcher = {
    getDm: jest.fn(() => adapter),
    supportsDm: jest.fn(() => true),
  };
  const service = new InboxService(
    { emit: jest.fn() } as never,
    dispatcher as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { countsChanged: jest.fn() } as never,
    { syncThread: jest.fn(() => Promise.resolve({})) } as never,
    { enqueue: jest.fn(() => Promise.resolve(undefined)) } as never,
    { get: jest.fn() } as never,
    { newInbound: jest.fn() } as never,
    new SendLockService(new FakeSendLockRedis()),
    undefined,
    fakeR2 as never,
  );
  const i = service as unknown as Internals;
  i.assertWorkspaceAccess = () => Promise.resolve(undefined);
  i.resolveChannel = jest.fn(() =>
    Promise.resolve({ platformAccountId: 'acct' }),
  );
  i.loadMyDmIdentity = () => Promise.resolve({ platformId: 'acct' });
  i.loadSelfAuthor = () => Promise.resolve({});
  i.emitCounts = () => undefined;
  i.dmItemToDto = () => ({});
  i.stampAuthor = () => Promise.resolve();
  i.syncAfterAction = () => Promise.resolve();
  i.upsertDm = jest.fn(() =>
    Promise.resolve({ id: 'row', threadKey: `${CH}:conv` }),
  );
  return { service, adapter, i };
}

function onPlatform(platform: string) {
  script.channel = { id: CH, workspaceId: WS, platform };
}

async function refusal(p: Promise<unknown>): Promise<BadRequestException> {
  try {
    await p;
  } catch (e) {
    return e as BadRequestException;
  }
  throw new Error('expected a 400');
}

beforeEach(() => {
  script.parent = null;
  onPlatform('whatsapp');
});

describe('sendDm file limits', () => {
  it('a 6 MB photo on WhatsApp is refused with the copy, before the channel or adapter is touched', async () => {
    const { service, adapter, i } = build();
    const err = await refusal(
      service.sendDm(WS, USER, `${CH}:conv`, '', [PHOTO_6MB]),
    );
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe('WhatsApp takes photos up to 5 MB.');
    expect(i.resolveChannel).not.toHaveBeenCalled();
    expect(adapter.sendDmWithAttachments).not.toHaveBeenCalled();
  });

  it('one refused file stops the whole send (no partial sends)', async () => {
    const { service, adapter } = build();
    const ok = { ...PHOTO_6MB, size: 1000 };
    await refusal(service.sendDm(WS, USER, `${CH}:conv`, '', [ok, PHOTO_6MB]));
    expect(adapter.sendDmWithAttachments).not.toHaveBeenCalled();
  });

  it('our upload cap holds only our own uploads: a 30 MiB PDF from the Library goes to WhatsApp', async () => {
    const pdf = (url: string) => ({
      kind: 'file' as const,
      url,
      contentType: 'application/pdf',
      name: 'a.pdf',
      size: 30 * 1024 * 1024,
    });
    const { service, adapter } = build();
    const err = await refusal(
      service.sendDm(WS, USER, `${CH}:conv`, '', [
        pdf('https://pub.r2.dev/inbox/files/u1/1-abc.pdf'),
      ]),
    );
    expect(err.message).toBe('WhatsApp takes files up to 25 MB.');
    expect(adapter.sendDmWithAttachments).not.toHaveBeenCalled();

    await service.sendDm(WS, USER, `${CH}:conv`, '', [
      pdf('https://res.cloudinary.com/demo/raw/upload/a.pdf'),
    ]);
    expect(adapter.sendDmWithAttachments).toHaveBeenCalledTimes(1);
  });

  it('the same photo goes through on Telegram', async () => {
    onPlatform('telegram');
    const { service, adapter } = build();
    await service.sendDm(WS, USER, `${CH}:conv`, '', [PHOTO_6MB]);
    expect(adapter.sendDmWithAttachments).toHaveBeenCalledTimes(1);
  });
});

describe('sendDm contact + location', () => {
  it('a contact is sent with the card and stored with its name and metadata.contact', async () => {
    const { service, adapter, i } = build();
    await service.sendDm(WS, USER, `${CH}:conv`, '', undefined, {
      contact: CONTACT,
    });
    expect(adapter.sendDmCard).toHaveBeenCalledWith(
      { platformAccountId: 'acct' },
      'conv',
      { contact: CONTACT },
    );
    expect(adapter.sendDm).not.toHaveBeenCalled();
    const row = (i.upsertDm.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >;
    expect(row.text).toBe('Sara Khan');
    expect(row.metadata).toEqual({
      contact: {
        name: 'Sara Khan',
        phones: ['+92 300 1234567'],
        emails: [],
      },
    });
    expect(row.attachments).toBeUndefined();
  });

  it('a location is stored with metadata.location in the wire shape', async () => {
    const { service, i } = build();
    await service.sendDm(WS, USER, `${CH}:conv`, '', undefined, {
      location: PLACE,
    });
    const row = (i.upsertDm.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >;
    expect(row.text).toBe('Shahrah-e-Faisal, Karachi');
    expect(row.metadata).toEqual({
      location: {
        latitude: 24.86,
        longitude: 67.0,
        name: null,
        address: 'Shahrah-e-Faisal, Karachi',
      },
    });
  });

  it('a reply-to on a card resolves the parent and passes its platform id', async () => {
    script.parent = {
      id: 'p1',
      type: 'dm',
      channelId: CH,
      conversationId: 'conv',
      platformItemId: 'wamid.P',
      metadata: {},
    };
    const { service, adapter, i } = build();
    await service.sendDm(WS, USER, `${CH}:conv`, '', undefined, {
      location: PLACE,
      replyToItemId: 'p1',
    });
    expect(adapter.sendDmCard).toHaveBeenCalledWith(
      { platformAccountId: 'acct' },
      'conv',
      { location: PLACE },
      { replyToPlatformId: 'wamid.P' },
    );
    const row = (i.upsertDm.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >;
    expect(row.platformParentId).toBe('wamid.P');
    expect(row.metadata).toMatchObject({ replyChosen: true });
  });

  it.each([
    ['facebook', 'contact', "Facebook can't receive a contact card."],
    ['instagram', 'location', "Instagram can't receive a location."],
    ['slack', 'contact', "Slack can't receive a contact card."],
  ])(
    '%s has no card send: 400 %p before anything is sent',
    async (platform, which, copy) => {
      onPlatform(platform);
      const { service, adapter, i } = build(false);
      const err = await refusal(
        service.sendDm(
          WS,
          USER,
          `${CH}:conv`,
          '',
          undefined,
          which === 'contact' ? { contact: CONTACT } : { location: PLACE },
        ),
      );
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toBe(copy);
      expect(i.resolveChannel).not.toHaveBeenCalled();
      expect(adapter.sendDm).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'with files',
      [{ ...PHOTO_6MB, size: 10 }],
      { contact: CONTACT },
      "A contact card or a location can't be sent with files.",
    ],
    [
      'with text',
      undefined,
      { location: PLACE },
      'A contact card or a location is sent on its own, without text.',
    ],
    [
      'both cards',
      undefined,
      { contact: CONTACT, location: PLACE },
      'Send a contact card or a location, not both.',
    ],
  ])(
    'a card %s is refused before sending',
    async (label, files, opts, copy) => {
      const { service, adapter } = build();
      const err = await refusal(
        service.sendDm(
          WS,
          USER,
          `${CH}:conv`,
          label === 'with text' ? 'hello' : '',
          files,
          opts,
        ),
      );
      expect(err.message).toBe(copy);
      expect(adapter.sendDmCard).not.toHaveBeenCalled();
      expect(adapter.sendDmWithAttachments).not.toHaveBeenCalled();
    },
  );
});
