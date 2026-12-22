import { Logger } from '@nestjs/common';
import {
  classifyDiscordAttachment,
  DiscordIngestProcessor,
} from './discord-ingest.processor';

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
  return {
    db: {
      select: jest.fn(() => chain()),
      selectDistinct: jest.fn(() => chain()),
    },
  };
});

describe('classifyDiscordAttachment', () => {
  it('maps image content types', () => {
    expect(classifyDiscordAttachment('image/png')).toEqual({
      r2Kind: 'image',
      dmKind: 'image',
    });
  });

  it('maps video content types', () => {
    expect(classifyDiscordAttachment('video/mp4')).toEqual({
      r2Kind: 'video',
      dmKind: 'video',
    });
  });

  it('maps audio to voice', () => {
    expect(classifyDiscordAttachment('audio/ogg')).toEqual({
      r2Kind: 'voice',
      dmKind: 'voice',
    });
  });

  it('falls back to file for unknown / missing content type', () => {
    expect(classifyDiscordAttachment(undefined)).toEqual({
      r2Kind: 'file',
      dmKind: 'file',
    });
    expect(classifyDiscordAttachment('application/pdf')).toEqual({
      r2Kind: 'file',
      dmKind: 'file',
    });
  });
});

describe('DiscordIngestProcessor worker options', () => {
  it('runs up to 5 jobs at once', () => {
    expect(
      Reflect.getMetadata('bullmq:worker_metadata', DiscordIngestProcessor),
    ).toEqual({ concurrency: 5 });
  });
});

describe('DiscordIngestProcessor delete that beats its create', () => {
  const MSG = { id: 'm1', channel_id: 'c1', guild_id: 'g1' };

  const setup = (found: boolean) => {
    const inbox = {
      softDeleteDmByPlatformItemId: jest.fn(() => Promise.resolve(found)),
    };
    const queue = { add: jest.fn(() => Promise.resolve()) };
    const proc = new DiscordIngestProcessor(
      inbox as never,
      {} as never,
      {} as never,
      queue as never,
      {} as never,
    );
    jest
      .spyOn(
        proc as unknown as { resolveChannels: () => Promise<unknown> },
        'resolveChannels',
      )
      .mockResolvedValue([{ id: 7, workspaceId: 'w1' }]);
    return { proc, queue };
  };
  const run = (proc: DiscordIngestProcessor, message: object) =>
    proc.process({ data: { type: 'delete', message } } as never);

  it('re-queues a delete that found no message, once, 30s later', async () => {
    const { proc, queue } = setup(false);
    await run(proc, MSG);
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(
      'delete',
      { type: 'delete', message: { ...MSG, retried: true } },
      expect.objectContaining({ delay: 30_000 }),
    );
  });

  it('does not re-queue a delete that was already retried', async () => {
    const { proc, queue } = setup(false);
    await run(proc, { ...MSG, retried: true });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('does not re-queue a delete that found its message', async () => {
    const { proc, queue } = setup(true);
    await run(proc, MSG);
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('DiscordIngestProcessor guild-less DM routing', () => {
  const ROWS = [
    { id: 1, workspaceId: 'wA', platformAccountId: 'gA' },
    { id: 2, workspaceId: 'wB', platformAccountId: 'gB' },
  ];
  const DM = {
    id: 'm1',
    channel_id: 'dm1',
    author: {
      id: 'u1',
      bot: false,
      username: 'asad',
      global_name: null,
      avatar: null,
    },
    content: 'hi',
    attachments: [],
    timestamp: '2026-12-17T10:00:00.000Z',
  };

  const setup = (member: (guildId: string) => Promise<boolean>) => {
    dbResults.length = 0;
    const inbox = {
      upsertDm: jest.fn(() => Promise.resolve()),
      softDeleteDmByPlatformItemId: jest.fn(() => Promise.resolve(true)),
    };
    const discord = {
      isGuildMember: jest.fn((guildId: string) => member(guildId)),
      avatarUrl: () => null,
    };
    const queue = { add: jest.fn(() => Promise.resolve()) };
    const proc = new DiscordIngestProcessor(
      inbox as never,
      discord as never,
      {} as never,
      queue as never,
      {} as never,
    );
    return { proc, inbox, discord, queue };
  };
  const run = (
    proc: DiscordIngestProcessor,
    type: string,
    message: object,
    attemptsMade = 0,
  ) =>
    proc.process({
      data: { type, message },
      attemptsMade,
      opts: { attempts: 3 },
    } as never);

  afterEach(() => jest.restoreAllMocks());

  it('delivers a DM only to the workspace whose server has the sender', async () => {
    const { proc, inbox } = setup((g) => Promise.resolve(g === 'gB'));
    dbResults.push(ROWS, []);
    await run(proc, 'create', DM);
    expect(inbox.upsertDm).toHaveBeenCalledTimes(1);
    expect(inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'wB', channelId: 2 }),
    );
  });

  it('drops a DM from a user in no connected server, and logs it', async () => {
    const { proc, inbox } = setup(() => Promise.resolve(false));
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    dbResults.push(ROWS, []);
    await run(proc, 'create', DM);
    expect(inbox.upsertDm).not.toHaveBeenCalled();
    expect(warn.mock.calls.map((c) => String(c[0]))).toContainEqual(
      expect.stringContaining('matches no connected server — dropped'),
    );
  });

  it('retries a membership error while attempts remain', async () => {
    const { proc, inbox } = setup(() =>
      Promise.reject(Object.assign(new Error('unavailable'), { status: 503 })),
    );
    dbResults.push(ROWS, []);
    await expect(run(proc, 'create', DM)).rejects.toThrow('unavailable');
    expect(inbox.upsertDm).not.toHaveBeenCalled();
  });

  it('routes a DM delete only to rows holding the thread', async () => {
    const { proc, inbox, discord } = setup(() => Promise.resolve(true));
    dbResults.push(ROWS, [{ channelId: 2 }]);
    await run(proc, 'delete', { id: 'm1', channel_id: 'dm1' });
    expect(inbox.softDeleteDmByPlatformItemId).toHaveBeenCalledTimes(1);
    expect(inbox.softDeleteDmByPlatformItemId).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 2 }),
    );
    expect(discord.isGuildMember).not.toHaveBeenCalled();
  });

  it('on the last attempt, a server whose check keeps failing does not block the others', async () => {
    const { proc, inbox } = setup((g) =>
      g === 'gA'
        ? Promise.reject(
            Object.assign(new Error('unavailable'), { status: 503 }),
          )
        : Promise.resolve(true),
    );
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    dbResults.push(ROWS, []);
    await run(proc, 'create', DM, 2);
    expect(inbox.upsertDm).toHaveBeenCalledTimes(1);
    expect(inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'wB' }),
    );
  });

  it('re-queues a delete of a brand-new DM whose create has not landed yet', async () => {
    const { proc, queue, inbox } = setup(() => Promise.resolve(true));
    dbResults.push(ROWS, []);
    await run(proc, 'delete', { id: 'm1', channel_id: 'dm1' });
    expect(inbox.softDeleteDmByPlatformItemId).not.toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledWith(
      'delete',
      {
        type: 'delete',
        message: { id: 'm1', channel_id: 'dm1', retried: true },
      },
      expect.objectContaining({ delay: 30_000 }),
    );
  });

  it('does not re-queue that delete a second time', async () => {
    const { proc, queue } = setup(() => Promise.resolve(true));
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    dbResults.push(ROWS, []);
    await run(proc, 'delete', { id: 'm1', channel_id: 'dm1', retried: true });
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('DiscordIngestProcessor guild channels chosen for the inbox', () => {
  const ROWS = [
    {
      id: 1,
      workspaceId: 'wA',
      platformAccountId: 'g1',
      metadata: { inboxChannelIds: ['general'] },
    },
    {
      id: 2,
      workspaceId: 'wB',
      platformAccountId: 'g1',
      metadata: { inboxChannelIds: ['support'] },
    },
  ];
  const MSG = {
    id: 'm1',
    channel_id: 'general',
    guild_id: 'g1',
    author: {
      id: 'u1',
      bot: false,
      username: 'asad',
      global_name: 'Asad',
      avatar: null,
    },
    content: '<@1517> hi',
    clean_content: '@Schedura hi',
    channel_name: 'general',
    guild_name: 'Acme',
    parent_channel_id: null,
    mentions_bot: false,
    edited_timestamp: null,
    mentions: [],
    attachments: [],
    timestamp: '2026-12-18T10:00:00.000Z',
  };

  const setup = (edited = true) => {
    dbResults.length = 0;
    const inbox = {
      upsertDm: jest.fn(() => Promise.resolve()),
      editDmByPlatformItemId: jest.fn(() => Promise.resolve(edited)),
    };
    const discord = {
      avatarUrl: () => null,
      downloadAttachment: jest.fn(() =>
        Promise.resolve({ buffer: Buffer.from('x'), contentType: 'image/png' }),
      ),
    };
    const r2 = {
      uploadBuffer: jest.fn(() =>
        Promise.resolve({ publicUrl: 'https://r2.example/x.png' }),
      ),
    };
    const proc = new DiscordIngestProcessor(
      inbox as never,
      discord as never,
      r2 as never,
      { add: jest.fn() } as never,
      {} as never,
    );
    return { proc, inbox, discord, r2 };
  };
  const run = (proc: DiscordIngestProcessor, type: string, message: object) =>
    proc.process({
      data: { type, message },
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as never);

  it('a guild linked by two workspaces reaches only the one that chose the channel', async () => {
    const { proc, inbox } = setup();
    dbResults.push(ROWS);
    await run(proc, 'create', MSG);
    expect(inbox.upsertDm).toHaveBeenCalledTimes(1);
    expect(inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'wA', channelId: 1 }),
    );
  });

  it('a thread under a chosen channel reaches that workspace', async () => {
    const { proc, inbox } = setup();
    dbResults.push(ROWS);
    await run(proc, 'create', {
      ...MSG,
      channel_id: 'thread-9',
      parent_channel_id: 'support',
    });
    expect(inbox.upsertDm).toHaveBeenCalledTimes(1);
    expect(inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'wB',
        conversationId: 'thread-9',
      }),
    );
  });

  it('an unchosen channel without a mention reaches no one, and logs nothing', async () => {
    const { proc, inbox } = setup();
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    dbResults.push(ROWS);
    await run(proc, 'create', { ...MSG, channel_id: 'random' });
    expect(inbox.upsertDm).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a mention reaches every workspace of the guild', async () => {
    const { proc, inbox } = setup();
    dbResults.push(ROWS);
    await run(proc, 'create', {
      ...MSG,
      channel_id: 'random',
      mentions_bot: true,
    });
    expect(inbox.upsertDm).toHaveBeenCalledTimes(2);
  });

  it('a job queued by the old gateway (no mentions_bot, no clean_content) still ingests', async () => {
    const { proc, inbox } = setup();
    dbResults.push([{ ...ROWS[0], metadata: {} }]);
    const old = {
      id: 'm1',
      channel_id: 'random',
      guild_id: 'g1',
      author: MSG.author,
      content: '<@1517> hi',
      mentions: [{ id: '1517' }],
      attachments: [],
      timestamp: MSG.timestamp,
    };
    await run(proc, 'create', old);
    expect(inbox.upsertDm).toHaveBeenCalledTimes(1);
    expect(inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ text: '<@1517> hi' }),
    );
  });

  it('stores the readable text and keeps the names and the raw text in metadata', async () => {
    const { proc, inbox } = setup();
    dbResults.push(ROWS);
    await run(proc, 'create', MSG);
    expect(inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '@Schedura hi',
        metadata: {
          guildId: 'g1',
          channelName: 'general',
          guildName: 'Acme',
          rawContent: '<@1517> hi',
        },
      }),
    );
  });

  it('an edit rewrites the stored text', async () => {
    const { proc, inbox } = setup(true);
    dbResults.push(ROWS);
    await run(proc, 'update', {
      ...MSG,
      clean_content: '@Schedura hi again',
      edited_timestamp: '2026-12-18T11:00:00.000Z',
    });
    expect(inbox.editDmByPlatformItemId).toHaveBeenCalledTimes(1);
    expect(inbox.editDmByPlatformItemId).toHaveBeenCalledWith({
      workspaceId: 'wA',
      channelId: 1,
      platformItemId: 'm1',
      text: '@Schedura hi again',
      editedAt: new Date('2026-12-18T11:00:00.000Z'),
    });
    expect(inbox.upsertDm).not.toHaveBeenCalled();
  });

  it('an edit of a message never stored is upserted like a create', async () => {
    const { proc, inbox } = setup(false);
    dbResults.push(ROWS);
    await run(proc, 'update', {
      ...MSG,
      edited_timestamp: '2026-12-18T11:00:00.000Z',
    });
    expect(inbox.upsertDm).toHaveBeenCalledTimes(1);
    expect(inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'wA', text: '@Schedura hi' }),
    );
  });

  it('an update that is not an edit (embed resolved) does not stamp an edit, and stores nothing', async () => {
    const { proc, inbox } = setup(true);
    dbResults.push(ROWS);
    await run(proc, 'update', MSG);
    expect(inbox.editDmByPlatformItemId).not.toHaveBeenCalled();
    expect(inbox.upsertDm).not.toHaveBeenCalled();
  });

  it('an update that is not an edit never re-uploads the attachments to R2', async () => {
    const { proc, inbox, discord, r2 } = setup(true);
    dbResults.push(ROWS);
    await run(proc, 'update', {
      ...MSG,
      attachments: [
        {
          id: 'a1',
          url: 'https://cdn.discordapp.com/a1.png',
          filename: 'a1.png',
          content_type: 'image/png',
        },
      ],
    });
    expect(discord.downloadAttachment).not.toHaveBeenCalled();
    expect(r2.uploadBuffer).not.toHaveBeenCalled();
    expect(inbox.upsertDm).not.toHaveBeenCalled();
  });

  it('a file arrives with its name and the size we stored, not the size Discord claimed', async () => {
    const { proc, inbox, discord } = setup();
    discord.downloadAttachment.mockResolvedValue({
      buffer: Buffer.alloc(2048),
      contentType: 'application/pdf',
    });
    dbResults.push([ROWS[0]]);
    await run(proc, 'create', {
      ...MSG,
      mentions_bot: true,
      attachments: [
        {
          id: 'a1',
          url: 'https://cdn.discordapp.com/a1.pdf',
          filename: 'menu.pdf',
          content_type: 'application/pdf',
          size: 999_999,
        },
      ],
    });
    expect(inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          {
            kind: 'file',
            url: 'https://r2.example/x.png',
            contentType: 'application/pdf',
            name: 'menu.pdf',
            size: 2048,
          },
        ],
      }),
    );
  });

  it('an attachment with no file name keeps name null', async () => {
    const { proc, inbox } = setup();
    dbResults.push([ROWS[0]]);
    await run(proc, 'create', {
      ...MSG,
      mentions_bot: true,
      attachments: [{ id: 'a2', url: 'https://cdn.discordapp.com/a2' }],
    });
    expect(inbox.upsertDm).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          expect.objectContaining({ kind: 'image', name: null, size: 1 }),
        ],
      }),
    );
  });

  it('an old-shape update (no edited_timestamp) still rewrites the text', async () => {
    const { proc, inbox } = setup(true);
    dbResults.push(ROWS);
    const old: Record<string, unknown> = { ...MSG, mentions_bot: true };
    delete old.edited_timestamp;
    await run(proc, 'update', old);
    expect(inbox.editDmByPlatformItemId).toHaveBeenCalledTimes(2);
    expect(inbox.editDmByPlatformItemId).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '@Schedura hi',
        editedAt: expect.any(Date) as unknown,
      }),
    );
  });
});

describe('DiscordIngestProcessor reactions', () => {
  const setup = () => {
    dbResults.length = 0;
    const reactions = { applyReaction: jest.fn(() => Promise.resolve(true)) };
    const discord = { isGuildMember: jest.fn(() => Promise.resolve(true)) };
    const proc = new DiscordIngestProcessor(
      {} as never,
      discord as never,
      {} as never,
      { add: jest.fn() } as never,
      reactions as never,
    );
    return { proc, reactions, discord };
  };
  const run = (proc: DiscordIngestProcessor, message: object) =>
    proc.process({ data: { type: 'reaction', message } } as never);
  const REACTION = {
    id: 'm1',
    channel_id: 'c1',
    guild_id: 'g1',
    user_id: 'u1',
    is_self: false,
    emoji: '👍',
    action: 'add',
  };

  it('an add lands on every live row of the server, under the user id', async () => {
    const { proc, reactions } = setup();
    dbResults.push([
      { id: 7, workspaceId: 'w1', metadata: { channelIds: ['other'] } },
      { id: 8, workspaceId: 'w2', metadata: null },
    ]);
    await run(proc, REACTION);
    expect(reactions.applyReaction.mock.calls).toEqual([
      [
        {
          channelId: 7,
          targetPlatformItemId: 'm1',
          actorKey: 'u1',
          emoji: '👍',
          conversationId: 'c1',
        },
      ],
      [
        {
          channelId: 8,
          targetPlatformItemId: 'm1',
          actorKey: 'u1',
          emoji: '👍',
          conversationId: 'c1',
        },
      ],
    ]);
  });

  it('a remove clears theirs only while it is still that emoji', async () => {
    const { proc, reactions } = setup();
    dbResults.push([{ id: 7, workspaceId: 'w1' }]);
    await run(proc, { ...REACTION, action: 'remove' });
    expect(reactions.applyReaction).toHaveBeenCalledWith({
      channelId: 7,
      targetPlatformItemId: 'm1',
      actorKey: 'u1',
      emoji: null,
      onlyIfCurrent: '👍',
      conversationId: 'c1',
    });
  });

  it("our bot's reaction is 'me'", async () => {
    const { proc, reactions } = setup();
    dbResults.push([{ id: 7, workspaceId: 'w1' }]);
    await run(proc, { ...REACTION, user_id: 'bot', is_self: true });
    expect(reactions.applyReaction).toHaveBeenCalledWith(
      expect.objectContaining({ actorKey: 'me' }),
    );
  });

  it('a DM reaction goes only to the rows holding the conversation, with no membership check', async () => {
    const { proc, reactions, discord } = setup();
    dbResults.push(
      [
        { id: 7, workspaceId: 'w1', platformAccountId: 'g1' },
        { id: 8, workspaceId: 'w2', platformAccountId: 'g2' },
      ],
      [{ channelId: 8 }],
    );
    await run(proc, { ...REACTION, guild_id: undefined });
    expect(discord.isGuildMember).not.toHaveBeenCalled();
    expect(reactions.applyReaction).toHaveBeenCalledTimes(1);
    expect(reactions.applyReaction).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 8 }),
    );
  });

  it('a reaction missing its message, user or emoji does nothing', async () => {
    const { proc, reactions } = setup();
    for (const bad of [
      { ...REACTION, id: undefined },
      { ...REACTION, user_id: '' },
      { ...REACTION, emoji: undefined },
    ]) {
      await run(proc, bad);
    }
    expect(reactions.applyReaction).not.toHaveBeenCalled();
  });
});
