import { TelegramIngestProcessor } from './telegram-ingest.processor';

// Telegram and R2 are mocks and the db hands out canned rows, so nothing here
// reaches the network or a database.

/** Results the mocked db hands out, one array per awaited query, in order. */
const dbResults: unknown[][] = [];

jest.mock('../../drizzle/db', () => {
  const chain = (): unknown =>
    new Proxy(
      {},
      {
        get(_t, prop: string) {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) =>
              res(dbResults.shift() ?? []);
          }
          return () => chain();
        },
      },
    );
  return { db: { select: jest.fn(() => chain()) } };
});

const CHANNEL = {
  id: 7,
  workspaceId: 'ws',
  platformAccountId: '999',
  connectionStatus: 'connected',
};

function setup(buffer: Buffer = Buffer.alloc(3)) {
  dbResults.length = 0;
  dbResults.push([CHANNEL]);
  const inbox = { upsertDm: jest.fn(() => Promise.resolve(null)) };
  const tg = {
    resolveEntities: (text: string) => text,
    getFile: jest.fn((fileId: string) =>
      Promise.resolve({ file_path: `documents/${fileId}.bin` }),
    ),
    downloadFile: jest.fn(() =>
      Promise.resolve({ buffer, contentType: 'application/octet-stream' }),
    ),
  };
  const telegram = { forToken: () => tg };
  const r2 = {
    uploadBuffer: jest.fn(() =>
      Promise.resolve({ publicUrl: 'https://r2.example/f' }),
    ),
  };
  const channelService = { getAccessToken: () => Promise.resolve('tok') };
  const proc = new TelegramIngestProcessor(
    inbox as never,
    telegram as never,
    r2 as never,
    channelService as never,
    {} as never,
  );
  return { proc, inbox, r2 };
}

const run = (proc: TelegramIngestProcessor, message: object) =>
  proc.process({
    id: 'j1',
    data: {
      channelId: 7,
      workspaceId: 'ws',
      update: {
        message: {
          message_id: 42,
          date: 1766300000,
          chat: { id: 5, type: 'private' },
          ...message,
        },
      },
    },
  } as never);

const attachmentsOf = (inbox: { upsertDm: jest.Mock }) =>
  (inbox.upsertDm.mock.calls[0] as [{ attachments?: unknown[] }])[0]
    .attachments;

describe('TelegramIngestProcessor attachments', () => {
  it('a document arrives with its file name and the size we stored', async () => {
    const { proc, inbox } = setup(Buffer.alloc(2048));
    await run(proc, {
      document: {
        file_id: 'doc1',
        file_name: 'invoice.pdf',
        mime_type: 'application/pdf',
        // What Telegram claims; the stored size must come from the bytes.
        file_size: 999_999,
      },
    });
    expect(attachmentsOf(inbox)).toEqual([
      {
        kind: 'file',
        url: 'https://r2.example/f',
        contentType: 'application/pdf',
        name: 'invoice.pdf',
        size: 2048,
      },
    ]);
  });

  it('a photo has no name, not the file path tail, and keeps its stored size', async () => {
    const { proc, inbox, r2 } = setup(Buffer.alloc(512));
    await run(proc, {
      photo: [
        { file_id: 'small', file_size: 10 },
        { file_id: 'large', file_size: 100 },
      ],
    });
    // The upload still gets a key name; only the shown name stays empty.
    expect(r2.uploadBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ filename: 'large.bin' }),
    );
    expect(attachmentsOf(inbox)).toEqual([
      expect.objectContaining({ kind: 'image', name: null, size: 512 }),
    ]);
  });
});

const firstCall = (inbox: { upsertDm: jest.Mock }) =>
  (
    inbox.upsertDm.mock.calls[0] as [
      {
        text: string;
        metadata: Record<string, unknown>;
        attachments?: unknown;
      },
    ]
  )[0];

describe('TelegramIngestProcessor locations and contacts', () => {
  it('a location is stored on metadata.location, as Location', async () => {
    const { proc, inbox } = setup();
    await run(proc, {
      location: { latitude: 51.5007, longitude: -0.1246, live_period: 60 },
    });
    const row = firstCall(inbox);
    expect(row.text).toBe('Location');
    expect(row.metadata).toEqual({
      chatType: 'private',
      location: {
        latitude: 51.5007,
        longitude: -0.1246,
        name: null,
        address: null,
      },
    });
    expect(row.attachments).toBeUndefined();
  });

  it('a venue keeps its title and address, and reads as its title', async () => {
    const { proc, inbox } = setup();
    const at = { latitude: 48.8584, longitude: 2.2945 };
    await run(proc, {
      // Telegram sets `location` too on a venue, for older clients.
      location: at,
      venue: {
        location: at,
        title: 'Eiffel Tower',
        address: 'Champ de Mars, Paris',
        foursquare_id: 'x',
      },
    });
    const row = firstCall(inbox);
    expect(row.text).toBe('Eiffel Tower');
    expect(row.metadata.location).toEqual({
      ...at,
      name: 'Eiffel Tower',
      address: 'Champ de Mars, Paris',
    });
  });

  it('a contact is stored on metadata.contact, as its name', async () => {
    const { proc, inbox } = setup();
    await run(proc, {
      contact: {
        phone_number: '+44 20 7946 0958',
        first_name: 'Jane',
        last_name: 'Doe',
        user_id: 123,
      },
    });
    const row = firstCall(inbox);
    expect(row.text).toBe('Jane Doe');
    expect(row.metadata.contact).toEqual({
      name: 'Jane Doe',
      phones: ['+442079460958'],
      emails: [],
    });
  });

  it('a contact without a last name or a +, still reads', async () => {
    const { proc, inbox } = setup();
    await run(proc, {
      contact: { phone_number: '15551234567', first_name: 'Sam' },
    });
    expect(firstCall(inbox).metadata.contact).toEqual({
      name: 'Sam',
      phones: ['15551234567'],
      emails: [],
    });
  });

  it('junk location / contact never fails the message: Location / Contact, no data', async () => {
    const { proc, inbox } = setup();
    // One channel row per job.
    dbResults.push([CHANNEL], [CHANNEL]);
    await run(proc, { location: { latitude: 'x' } });
    await run(proc, { contact: { phone_number: '+1555', first_name: '  ' } });
    await run(proc, { venue: 'junk' });
    const rows = (
      inbox.upsertDm.mock.calls as unknown as [
        { text: string; metadata: Record<string, unknown> },
      ][]
    ).map((c) => c[0]);
    expect(rows.map((r) => r.text)).toEqual([
      'Location',
      'Contact',
      'Location',
    ]);
    for (const r of rows) expect(r.metadata).toEqual({ chatType: 'private' });
  });

  it('a plain text message gets no location or contact', async () => {
    const { proc, inbox } = setup();
    await run(proc, { text: 'hello' });
    const row = firstCall(inbox);
    expect(row.text).toBe('hello');
    expect(row.metadata).toEqual({ chatType: 'private' });
  });
});

describe('TelegramIngestProcessor message ids are per chat', () => {
  // Telegram numbers messages per chat, and inbox_items is unique on
  // (channel_id, platform_item_id): a bare message_id lets chat B's 5
  // overwrite chat A's 5 on the same bot.
  const idsOf = (inbox: { upsertDm: jest.Mock }) =>
    (
      inbox.upsertDm.mock.calls as [
        {
          conversationId: string;
          platformItemId: string;
          platformParentId: string | null;
        },
      ][]
    ).map(([row]) => row);

  it('two chats on one bot, each sending message 5, store two distinct platform ids', async () => {
    const { proc, inbox } = setup();
    await run(proc, { message_id: 5, chat: { id: 100, type: 'private' } });
    dbResults.push([CHANNEL]);
    await run(proc, { message_id: 5, chat: { id: 200, type: 'private' } });
    const [a, b] = idsOf(inbox);
    expect(a).toMatchObject({ conversationId: '100', platformItemId: '100:5' });
    expect(b).toMatchObject({ conversationId: '200', platformItemId: '200:5' });
    expect(a.platformItemId).not.toBe(b.platformItemId);
  });

  it('a reply is qualified by the same chat; a group chat id keeps its minus sign', async () => {
    const { proc, inbox } = setup();
    await run(proc, {
      message_id: 8,
      chat: { id: -1001234, type: 'supergroup' },
      text: 'yes',
      reply_to_message: {
        message_id: 3,
        date: 1766299000,
        chat: { id: -1001234, type: 'supergroup' },
      },
    });
    const [row] = idsOf(inbox);
    expect(row.platformItemId).toBe('-1001234:8');
    expect(row.platformParentId).toBe('-1001234:3');
  });

  it('a message that replies to nothing has no parent', async () => {
    const { proc, inbox } = setup();
    await run(proc, { text: 'hi' });
    expect(idsOf(inbox)[0].platformParentId).toBeNull();
  });
});

describe('TelegramIngestProcessor edits and reactions', () => {
  function setupFull() {
    dbResults.length = 0;
    dbResults.push([CHANNEL]);
    const inbox = {
      upsertDm: jest.fn(() => Promise.resolve(null)),
      editDmByPlatformItemId: jest.fn(() => Promise.resolve(true)),
    };
    const tg = { resolveEntities: (text: string) => `resolved:${text}` };
    const telegram = { forToken: () => tg };
    const channelService = {
      getAccessToken: jest.fn(() => Promise.resolve('tok')),
    };
    const reactions = {
      applyReaction: jest.fn(() => Promise.resolve(true)),
      notifyChanged: jest.fn(() => Promise.resolve()),
    };
    const proc = new TelegramIngestProcessor(
      inbox as never,
      telegram as never,
      {} as never,
      channelService as never,
      reactions as never,
    );
    return { proc, inbox, reactions, channelService };
  }
  const runUpdate = (proc: TelegramIngestProcessor, update: object) =>
    proc.process({
      id: 'j2',
      data: { channelId: 7, workspaceId: 'ws', update },
    } as never);

  const edited = (over: object = {}) => ({
    edited_message: {
      message_id: 42,
      date: 1766300000,
      edit_date: 1766300100,
      chat: { id: 5, type: 'private' },
      from: { id: 11, is_bot: false, first_name: 'Ali' },
      text: 'fixed typo',
      ...over,
    },
  });

  it('an edited message rewrites the stored text and refreshes the open chat', async () => {
    const { proc, inbox, reactions } = setupFull();
    dbResults.push([{ id: 'row-42' }]); // held in chat 5
    await runUpdate(proc, edited());
    expect(inbox.editDmByPlatformItemId).toHaveBeenCalledWith({
      workspaceId: 'ws',
      channelId: 7,
      platformItemId: '5:42',
      text: 'resolved:fixed typo',
      editedAt: new Date(1766300100 * 1000),
    });
    expect(reactions.notifyChanged).toHaveBeenCalledWith(7, '5:42');
    expect(inbox.upsertDm).not.toHaveBeenCalled();
  });

  it('a caption edit counts; a message we do not hold in that chat changes nothing', async () => {
    const a = setupFull();
    dbResults.push([{ id: 'row' }]);
    await runUpdate(
      a.proc,
      edited({ text: undefined, caption: 'new caption' }),
    );
    expect(a.inbox.editDmByPlatformItemId).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'resolved:new caption' }),
    );

    const b = setupFull();
    dbResults.push([]); // not held in this chat (ids repeat across chats)
    await runUpdate(b.proc, edited());
    expect(b.inbox.editDmByPlatformItemId).not.toHaveBeenCalled();
    expect(b.reactions.notifyChanged).not.toHaveBeenCalled();
    expect(b.inbox.upsertDm).not.toHaveBeenCalled();
  });

  it('a live-location move (an edit with no text) is ignored', async () => {
    const { proc, inbox } = setupFull();
    await runUpdate(
      proc,
      edited({ text: undefined, location: { latitude: 1, longitude: 2 } }),
    );
    expect(inbox.editDmByPlatformItemId).not.toHaveBeenCalled();
  });

  it('an edit that changed no row does not refresh', async () => {
    const { proc, inbox, reactions } = setupFull();
    dbResults.push([{ id: 'row' }]);
    inbox.editDmByPlatformItemId.mockResolvedValue(false);
    await runUpdate(proc, edited());
    expect(reactions.notifyChanged).not.toHaveBeenCalled();
  });

  const reaction = (over: object = {}) => ({
    message_reaction: {
      chat: { id: 5, type: 'private' },
      message_id: 42,
      user: { id: 11, is_bot: false, first_name: 'Ali' },
      date: 1766300200,
      old_reaction: [],
      new_reaction: [{ type: 'emoji', emoji: '👍' }],
      ...over,
    },
  });

  it('a reaction applies the first emoji under the user id, scoped to the chat', async () => {
    const { proc, reactions, channelService } = setupFull();
    await runUpdate(
      proc,
      reaction({
        new_reaction: [
          { type: 'custom_emoji', custom_emoji_id: 'x' },
          { type: 'emoji', emoji: '🔥' },
          { type: 'emoji', emoji: '👍' },
        ],
      }),
    );
    expect(reactions.applyReaction).toHaveBeenCalledWith({
      channelId: 7,
      targetPlatformItemId: '5:42',
      actorKey: '11',
      emoji: '🔥',
      conversationId: '5',
    });
    // No token needed for a reaction.
    expect(channelService.getAccessToken).not.toHaveBeenCalled();
  });

  it('an empty new_reaction (or only custom / paid) removes theirs', async () => {
    for (const newReaction of [[], [{ type: 'paid' }], undefined]) {
      const { proc, reactions } = setupFull();
      await runUpdate(proc, reaction({ new_reaction: newReaction }));
      expect(reactions.applyReaction).toHaveBeenCalledWith(
        expect.objectContaining({ actorKey: '11', emoji: null }),
      );
    }
  });

  it('an anonymous reaction uses the actor chat; one with no actor is dropped', async () => {
    const a = setupFull();
    await runUpdate(
      a.proc,
      reaction({ user: undefined, actor_chat: { id: -100 } }),
    );
    expect(a.reactions.applyReaction).toHaveBeenCalledWith(
      expect.objectContaining({ actorKey: '-100' }),
    );
    const b = setupFull();
    await runUpdate(b.proc, reaction({ user: undefined }));
    expect(b.reactions.applyReaction).not.toHaveBeenCalled();
  });

  it('an edit and a reaction in a group chat look up the chat-qualified id', async () => {
    const group = { id: -1001234, type: 'supergroup' };
    const a = setupFull();
    dbResults.push([{ id: 'row' }]);
    await runUpdate(a.proc, edited({ message_id: 5, chat: group }));
    expect(a.inbox.editDmByPlatformItemId).toHaveBeenCalledWith(
      expect.objectContaining({ platformItemId: '-1001234:5' }),
    );
    expect(a.reactions.notifyChanged).toHaveBeenCalledWith(7, '-1001234:5');

    const b = setupFull();
    await runUpdate(b.proc, reaction({ message_id: 5, chat: group }));
    expect(b.reactions.applyReaction).toHaveBeenCalledWith(
      expect.objectContaining({
        targetPlatformItemId: '-1001234:5',
        conversationId: '-1001234',
      }),
    );
  });

  it('the same message id in two chats targets two different messages', async () => {
    const a = setupFull();
    await runUpdate(a.proc, reaction({ message_id: 5, chat: { id: 100 } }));
    dbResults.push([CHANNEL]);
    await runUpdate(a.proc, reaction({ message_id: 5, chat: { id: 200 } }));
    const targets = (
      a.reactions.applyReaction.mock.calls as unknown as [
        { targetPlatformItemId: string },
      ][]
    ).map(([i]) => i.targetPlatformItemId);
    expect(targets).toEqual(['100:5', '200:5']);
  });
});

describe('TelegramIngestProcessor author avatars', () => {
  afterEach(() => jest.restoreAllMocks());

  function avatarSetup(fileId: string | null) {
    const { proc, r2 } = setup();
    const tg = {
      getUserProfilePhotoFileId: jest.fn(() => Promise.resolve(fileId)),
      getFile: jest.fn(() => Promise.resolve({ file_path: 'photos/a.jpg' })),
      downloadFile: jest.fn(() =>
        Promise.resolve({ buffer: Buffer.alloc(4), contentType: 'image/jpeg' }),
      ),
    };
    const resolve = () =>
      (
        proc as unknown as {
          resolveAuthorAvatar: (
            tg: unknown,
            authorId: string,
            workspaceId: string,
            channelId: number,
          ) => Promise<string | null>;
        }
      ).resolveAuthorAvatar(tg, '42', 'ws', 7);
    return { tg, r2, resolve };
  }

  it('a user with no photo is asked again after an hour, not before', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { tg, resolve } = avatarSetup(null);

    await expect(resolve()).resolves.toBeNull();
    now.mockReturnValue(1_000_000 + 59 * 60 * 1000);
    await expect(resolve()).resolves.toBeNull();
    expect(tg.getUserProfilePhotoFileId).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + 61 * 60 * 1000);
    await resolve();
    expect(tg.getUserProfilePhotoFileId).toHaveBeenCalledTimes(2);
  });

  it('a failed fetch is retried after an hour too', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { tg, resolve } = avatarSetup('f1');
    tg.getFile.mockRejectedValueOnce(new Error('Telegram 502'));

    await expect(resolve()).resolves.toBeNull();
    now.mockReturnValue(1_000_000 + 61 * 60 * 1000);
    await expect(resolve()).resolves.toBe('https://r2.example/f');
    expect(tg.getFile).toHaveBeenCalledTimes(2);
  });

  it('a rehosted avatar stays cached', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { tg, resolve } = avatarSetup('f1');

    await expect(resolve()).resolves.toBe('https://r2.example/f');
    now.mockReturnValue(1_000_000 + 48 * 60 * 60 * 1000);
    await expect(resolve()).resolves.toBe('https://r2.example/f');
    expect(tg.getUserProfilePhotoFileId).toHaveBeenCalledTimes(1);
  });
});
