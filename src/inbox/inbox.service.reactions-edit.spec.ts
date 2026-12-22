// Phase D: react to a DM, edit our own DM, and delete every part of a send.
// Every refusal happens before the adapter is called; a platform failure maps
// like a DM send; a delete that fails part-way keeps the row.
import {
  BadRequestException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

interface UpdateLog {
  set: Record<string, unknown>;
  where: string;
  params: unknown[];
}
const updates: UpdateLog[] = [];
const script = {
  item: null as Record<string, unknown> | null,
  // What the next inboxItems.findFirst calls return, in order, before `item`.
  findQueue: [] as unknown[],
  // What an update ... returning() hands back.
  returning: [] as unknown[],
};

function chain(
  result: () => unknown,
  onCall?: (n: string, a: unknown[]) => void,
) {
  const c: unknown = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown) => res(result());
        }
        return (...args: unknown[]) => {
          onCall?.(prop, args);
          return c;
        };
      },
    },
  );
  return c;
}

const render = (s: unknown) => new PgDialect().sqlToQuery(s as SQL);

jest.mock('../drizzle/db', () => ({
  db: {
    // The DM window query: the customer wrote a minute ago.
    select: jest.fn(() => chain(() => [{ at: new Date(Date.now() - 60_000) }])),
    update: jest.fn(() => {
      const entry: UpdateLog = { set: {}, where: '', params: [] };
      updates.push(entry);
      return chain(
        () => script.returning,
        (name, args) => {
          if (name === 'set') entry.set = args[0] as Record<string, unknown>;
          if (name === 'where') {
            const q = render(args[0]);
            entry.where = q.sql;
            entry.params = q.params;
          }
        },
      );
    }),
    query: {
      inboxItems: {
        findFirst: jest.fn(() =>
          Promise.resolve(
            script.findQueue.length > 0
              ? script.findQueue.shift()
              : script.item,
          ),
        ),
      },
      socialMediaChannels: { findFirst: jest.fn(() => Promise.resolve(null)) },
      users: { findFirst: jest.fn(() => Promise.resolve(null)) },
    },
  },
}));

import { InboxService } from './inbox.service';
import { FakeSendLockRedis } from './testing/fake-send-lock-redis';
import { SendLockService } from './conversations/services/send-lock.service';
import { InboxSendError } from './conversations/lib/send-error';

const WS = 'ws-1';
const USER = 'u1';
const CH = 7;
const KEY = `${CH}:conv`;
const CHANNEL = { id: CH, platformAccountId: 'acct' };

function dm(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'row-1',
    workspaceId: WS,
    channelId: CH,
    platform: 'whatsapp',
    type: 'dm',
    platformItemId: 'm1',
    conversationId: 'conv',
    threadKey: KEY,
    fromMe: true,
    status: 'replied',
    text: 'hello',
    metadata: {},
    ...over,
  };
}

interface Internals {
  assertWorkspaceAccess: jest.Mock;
  resolveChannel: jest.Mock;
  emitCounts(): void;
  syncAfterAction: jest.Mock;
}

function build(
  adapterOver: Record<string, unknown> = {},
  withReactions = true,
) {
  const adapter: Record<string, unknown> = {
    getReplyWindowState: jest.fn(() => Promise.resolve({ canReply: true })),
    reactToDm: jest.fn(() => Promise.resolve(undefined)),
    editDm: jest.fn(() => Promise.resolve(undefined)),
    deleteDm: jest.fn(() => Promise.resolve(true)),
    ...adapterOver,
  };
  for (const k of Object.keys(adapter)) {
    if (adapter[k] === undefined) delete adapter[k];
  }
  const dispatcher = {
    getDm: jest.fn(() => adapter),
    supportsDm: jest.fn(() => true),
  };
  const reactions = {
    applyReaction: jest.fn(() => Promise.resolve(true)),
    notifyChanged: jest.fn(() => Promise.resolve(undefined)),
  };
  const emitter = { emit: jest.fn() };
  const service = new InboxService(
    emitter as never,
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
    undefined,
    withReactions ? (reactions as never) : undefined,
  );
  const i = service as unknown as Internals;
  i.assertWorkspaceAccess = jest.fn(() => Promise.resolve(undefined));
  i.resolveChannel = jest.fn(() => Promise.resolve(CHANNEL));
  i.emitCounts = () => undefined;
  i.syncAfterAction = jest.fn(() => Promise.resolve(undefined));
  return {
    service,
    adapter: adapter as Record<string, jest.Mock>,
    reactions,
    emitter,
    internals: i,
  };
}
type Ctx = ReturnType<typeof build>;

async function refusal(p: Promise<unknown>): Promise<HttpException> {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpException) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

const messageOf = (e: HttpException): string => {
  const body = e.getResponse();
  return typeof body === 'string'
    ? body
    : String((body as { message?: unknown }).message);
};

/** Telegram's client throws a BadRequest that carries the Bot API description. */
const tgError = (method: string, description: string) =>
  new BadRequestException(`tg.${method} failed: Bad Request: ${description}`);

/** discord.js REST throws a DiscordAPIError: `code` is Discord's, `status` HTTP. */
const discordError = (code: number, status: number, message: string) =>
  Object.assign(new Error(message), { code, status });

const bodyOf = (e: HttpException) =>
  e.getResponse() as { code?: string; retryable?: boolean };

beforeEach(() => {
  updates.length = 0;
  script.item = dm();
  script.findQueue = [];
  script.returning = [];
});

describe('reactToDm', () => {
  const react = (c: Ctx, emoji: string | null, key = KEY) =>
    c.service.reactToDm(WS, USER, key, 'row-1', emoji);

  it('sends our reaction, then stores it as `me`, and returns the row as it stands', async () => {
    const c = build();
    const after = dm({ metadata: { reactions: { me: '👍' } } });
    script.findQueue = [dm(), after];
    const out = await react(c, '👍');
    expect(c.internals.assertWorkspaceAccess).toHaveBeenCalledWith(WS, USER);
    expect(c.internals.resolveChannel).toHaveBeenCalledWith(CH, WS, true);
    expect(c.adapter.reactToDm).toHaveBeenCalledWith(
      CHANNEL,
      'conv',
      'm1',
      '👍',
      undefined,
    );
    expect(c.reactions.applyReaction).toHaveBeenCalledWith({
      channelId: CH,
      targetPlatformItemId: 'm1',
      actorKey: 'me',
      emoji: '👍',
      conversationId: 'conv',
    });
    expect(out).toBe(after);
  });

  it('passes our previous emoji to the adapter', async () => {
    const c = build();
    script.item = dm({ metadata: { reactions: { me: '❤️', u9: '😂' } } });
    await react(c, '👍');
    expect(c.adapter.reactToDm).toHaveBeenCalledWith(
      CHANNEL,
      'conv',
      'm1',
      '👍',
      '❤️',
    );
  });

  it('null removes ours: the adapter gets null and the old emoji', async () => {
    const c = build();
    script.item = dm({ metadata: { reactions: { me: '👍' } } });
    await react(c, null);
    expect(c.adapter.reactToDm).toHaveBeenCalledWith(
      CHANNEL,
      'conv',
      'm1',
      null,
      '👍',
    );
    expect(c.reactions.applyReaction).toHaveBeenCalledWith(
      expect.objectContaining({ actorKey: 'me', emoji: null }),
    );
  });

  it('works on their message too', async () => {
    const c = build();
    script.item = dm({ fromMe: false, platform: 'telegram' });
    await react(c, '👍');
    expect(c.adapter.reactToDm).toHaveBeenCalled();
  });

  it.each([
    ['the same emoji again', { me: '👍' }, '👍'],
    ['removing when we have none', {}, null],
    ['removing when others reacted but we did not', { u2: '😂' }, null],
  ])('%s is a no-op success', async (_name, reactions, emoji) => {
    const c = build();
    script.item = dm({ metadata: { reactions } });
    const out = await react(c, emoji);
    expect(c.adapter.reactToDm).not.toHaveBeenCalled();
    expect(c.reactions.applyReaction).not.toHaveBeenCalled();
    expect(out).toEqual(script.item);
  });

  it.each([
    ['mastodon', 'Mastodon'],
    ['slack', 'Slack'],
    ['bluesky', 'Bluesky'],
  ])('refuses %s before any call', async (platform, label) => {
    const c = build();
    script.item = dm({ platform });
    const e = await refusal(react(c, '👍'));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(messageOf(e)).toBe(`${label} doesn't support reactions here.`);
    expect(c.adapter.reactToDm).not.toHaveBeenCalled();
    expect(c.internals.resolveChannel).not.toHaveBeenCalled();
  });

  it('refuses a listed platform whose adapter has no reactToDm', async () => {
    const c = build({ reactToDm: undefined });
    script.item = dm({ platform: 'instagram' });
    const e = await refusal(react(c, '👍'));
    expect(messageOf(e)).toBe("Instagram doesn't support reactions here.");
  });

  it.each([
    ['another conversation', { conversationId: 'other' }],
    ['another channel', { channelId: 8 }],
    ['a comment', { type: 'comment' }],
  ])('a message of %s is not found', async (_name, over) => {
    const c = build();
    script.item = dm(over);
    const e = await refusal(react(c, '👍'));
    expect(e).toBeInstanceOf(NotFoundException);
    expect(c.adapter.reactToDm).not.toHaveBeenCalled();
  });

  it('a missing message is not found', async () => {
    const c = build();
    script.item = null;
    expect(await refusal(react(c, '👍'))).toBeInstanceOf(NotFoundException);
  });

  it.each([
    ['deleted', { metadata: { deletedAt: '2026-12-22T00:00:00Z' } }],
    ['without a platform id', { platformItemId: '' }],
  ])('refuses a message %s', async (_name, over) => {
    const c = build();
    script.item = dm(over);
    const e = await refusal(react(c, '👍'));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(messageOf(e)).toBe("You can't react to that message.");
    expect(c.adapter.reactToDm).not.toHaveBeenCalled();
  });

  it('a closed reply window refuses it before the platform call', async () => {
    const c = build({
      getReplyWindowState: jest.fn(() =>
        Promise.resolve({
          canReply: false,
          reason: 'The 24-hour window closed.',
        }),
      ),
    });
    const e = await refusal(react(c, '👍'));
    expect(e.getStatus()).toBe(403);
    expect(c.adapter.reactToDm).not.toHaveBeenCalled();
  });

  it('a platform failure maps like a send and stores nothing', async () => {
    const c = build({
      reactToDm: jest.fn(() =>
        Promise.reject(new Error('429 Too Many Requests')),
      ),
    });
    const e = await refusal(react(c, '👍'));
    expect(e).toBeInstanceOf(InboxSendError);
    expect(e.getStatus()).toBe(429);
    expect(c.reactions.applyReaction).not.toHaveBeenCalled();
  });

  it('a disconnected channel is a CHANNEL_DISCONNECTED 409', async () => {
    const c = build();
    c.internals.resolveChannel.mockRejectedValue(new Error('token expired'));
    const e = await refusal(react(c, '👍'));
    expect(e.getStatus()).toBe(409);
  });

  it.each([
    [
      'telegram',
      'Telegram',
      tgError('setMessageReaction', 'message to react not found'),
    ],
    [
      'telegram',
      'Telegram',
      tgError('setMessageReaction', 'MESSAGE_ID_INVALID'),
    ],
    ['discord', 'Discord', discordError(10008, 404, 'Unknown Message')],
  ])(
    'a message gone from %s is a non-retryable 400 and stores nothing',
    async (platform, label, err) => {
      const c = build({ reactToDm: jest.fn(() => Promise.reject(err)) });
      script.item = dm({ platform });
      const e = await refusal(react(c, '👍'));
      expect(e).toBeInstanceOf(InboxSendError);
      expect(e.getStatus()).toBe(400);
      expect(messageOf(e)).toBe(`That message is no longer on ${label}.`);
      expect(bodyOf(e).retryable).toBe(false);
      expect(c.reactions.applyReaction).not.toHaveBeenCalled();
    },
  );

  it('another Discord failure still maps like a send', async () => {
    const c = build({
      reactToDm: jest.fn(() =>
        Promise.reject(discordError(10014, 400, 'Unknown Emoji')),
      ),
    });
    script.item = dm({ platform: 'discord' });
    const e = await refusal(react(c, '👍'));
    expect(e.getStatus()).toBe(502);
    expect(bodyOf(e).retryable).toBe(true);
  });

  it.each([['like'], ['<:party:123>'], ['👍👍']])(
    'an emoji storage cannot keep (%s) is a 400 before the platform call',
    async (emoji) => {
      const c = build();
      const e = await refusal(react(c, emoji));
      expect(e).toBeInstanceOf(BadRequestException);
      expect(messageOf(e)).toBe("That emoji can't be used as a reaction.");
      expect(c.adapter.reactToDm).not.toHaveBeenCalled();
      expect(c.reactions.applyReaction).not.toHaveBeenCalled();
    },
  );

  it('ℹ️ goes to the platform and is stored as is', async () => {
    const c = build();
    await react(c, 'ℹ️');
    expect(c.adapter.reactToDm).toHaveBeenCalledWith(
      CHANNEL,
      'conv',
      'm1',
      'ℹ️',
      undefined,
    );
    expect(c.reactions.applyReaction).toHaveBeenCalledWith(
      expect.objectContaining({ emoji: 'ℹ️' }),
    );
  });
});

describe('editDm', () => {
  const edit = (c: Ctx, text = 'fixed') =>
    c.service.editDm(WS, USER, KEY, 'row-1', text);

  beforeEach(() => {
    script.item = dm({ platform: 'telegram', platformItemId: '42' });
  });

  it('edits on the platform, stores the text and editedAt, and tells open chats', async () => {
    const c = build();
    const after = dm({
      platform: 'telegram',
      platformItemId: '42',
      text: 'fixed',
      metadata: { editedAt: 'x' },
    });
    script.returning = [after];
    const out = await edit(c);
    expect(c.internals.resolveChannel).toHaveBeenCalledWith(CH, WS, true);
    expect(c.adapter.editDm).toHaveBeenCalledWith(
      CHANNEL,
      'conv',
      '42',
      'fixed',
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].set.text).toBe('fixed');
    const meta = render(updates[0].set.metadata);
    expect(meta.sql).toContain('||');
    const merged = JSON.parse(meta.params[0] as string) as { editedAt: string };
    expect(Number.isNaN(Date.parse(merged.editedAt))).toBe(false);
    expect(updates[0].params).toContain('row-1');
    // A message deleted meanwhile is never revived.
    expect(updates[0].where).toContain("->>'deletedAt') IS NULL");
    expect(c.reactions.notifyChanged).toHaveBeenCalledWith(CH, '42');
    expect(c.internals.syncAfterAction).toHaveBeenCalledWith(WS, KEY, {
      kind: 'refresh',
    });
    expect(out).toBe(after);
  });

  it('the same text is a no-op success', async () => {
    const c = build();
    const out = await edit(c, 'hello');
    expect(c.adapter.editDm).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
    expect(out).toEqual(script.item);
  });

  it.each(['discord', 'mastodon', 'slack'])('edits on %s', async (platform) => {
    const c = build();
    script.item = dm({ platform, platformItemId: '42' });
    script.returning = [script.item];
    await edit(c);
    expect(c.adapter.editDm).toHaveBeenCalled();
  });

  it.each([
    ['whatsapp', 'WhatsApp'],
    ['facebook', 'Facebook'],
    ['instagram', 'Instagram'],
    ['bluesky', 'Bluesky'],
  ])('refuses %s before any call', async (platform, label) => {
    const c = build();
    script.item = dm({ platform });
    const e = await refusal(edit(c));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(messageOf(e)).toBe(`${label} doesn't let you edit a sent message.`);
    expect(c.adapter.editDm).not.toHaveBeenCalled();
    expect(c.internals.resolveChannel).not.toHaveBeenCalled();
  });

  it('refuses a listed platform whose adapter has no editDm', async () => {
    const c = build({ editDm: undefined });
    const e = await refusal(edit(c));
    expect(messageOf(e)).toBe("Telegram doesn't let you edit a sent message.");
  });

  it.each([
    ['their message', { fromMe: false }],
    ['a deleted message', { metadata: { deletedAt: '2026-12-22T00:00:00Z' } }],
    ['a message without a platform id', { platformItemId: '' }],
  ])('refuses %s', async (_name, over) => {
    const c = build();
    script.item = dm({ platform: 'telegram', platformItemId: '42', ...over });
    const e = await refusal(edit(c));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(messageOf(e)).toBe("That message can't be edited.");
    expect(c.adapter.editDm).not.toHaveBeenCalled();
  });

  it.each([
    [
      'attachments',
      { attachments: [{ kind: 'image', url: 'https://x/a.jpg' }] },
    ],
    ['a contact card', { contact: { name: 'Sara', phones: [], emails: [] } }],
    ['a location', { location: { latitude: 1, longitude: 2 } }],
  ])('refuses a message with %s', async (_name, metadata) => {
    const c = build();
    script.item = dm({ platform: 'telegram', platformItemId: '42', metadata });
    const e = await refusal(edit(c));
    expect(messageOf(e)).toBe('Only a text message can be edited.');
    expect(c.adapter.editDm).not.toHaveBeenCalled();
  });

  it('a message of another conversation is not found', async () => {
    const c = build();
    script.item = dm({ platform: 'telegram', conversationId: 'other' });
    expect(await refusal(edit(c))).toBeInstanceOf(NotFoundException);
  });

  it('a platform failure maps like a send and stores nothing', async () => {
    const c = build({
      editDm: jest.fn(() => Promise.reject(new Error('Bad Request: boom'))),
    });
    const e = await refusal(edit(c));
    expect(e).toBeInstanceOf(InboxSendError);
    expect(e.getStatus()).toBe(502);
    expect(updates).toHaveLength(0);
    expect(c.reactions.notifyChanged).not.toHaveBeenCalled();
  });

  it.each([
    [
      'telegram',
      'Telegram',
      tgError('editMessageText', 'message to edit not found'),
    ],
    ['telegram', 'Telegram', tgError('editMessageText', 'MESSAGE_ID_INVALID')],
    ['discord', 'Discord', discordError(10008, 404, 'Unknown Message')],
    ['discord', 'Discord', discordError(0, 404, '404: Not Found')],
  ])(
    'a message gone from %s is a non-retryable 400 and stores nothing',
    async (platform, label, err) => {
      const c = build({ editDm: jest.fn(() => Promise.reject(err)) });
      script.item = dm({ platform, platformItemId: '42' });
      const e = await refusal(edit(c));
      expect(e).toBeInstanceOf(InboxSendError);
      expect(e.getStatus()).toBe(400);
      expect(messageOf(e)).toBe(`That message is no longer on ${label}.`);
      expect(bodyOf(e).retryable).toBe(false);
      expect(updates).toHaveLength(0);
    },
  );

  it('another Telegram refusal is left as it was', async () => {
    const err = tgError('editMessageText', 'message is not modified');
    const c = build({ editDm: jest.fn(() => Promise.reject(err)) });
    const e = await refusal(edit(c));
    expect(e).toBe(err);
  });

  it('a row deleted during the edit is answered as it stands', async () => {
    const c = build();
    const gone = dm({ platform: 'telegram', metadata: { deletedAt: 'x' } });
    script.returning = [];
    script.findQueue = [script.item, gone];
    const out = await edit(c);
    expect(out).toBe(gone);
  });
});

describe('deleteDm deletes every part of a send', () => {
  const del = (c: Ctx) => c.service.deleteDm(WS, USER, 'row-1');
  const marked = () => updates.filter((u) => u.set.text === '[deleted]');

  beforeEach(() => {
    script.item = dm({
      platform: 'telegram',
      platformItemId: 'm1',
      metadata: { platformAliases: ['m2', 'm3'] },
    });
  });

  it('deletes the row id and each alias, then marks the row deleted', async () => {
    const c = build();
    const out = await del(c);
    expect(c.adapter.deleteDm.mock.calls.map((a: unknown[]) => a[2])).toEqual([
      'm1',
      'm2',
      'm3',
    ]);
    expect(c.adapter.deleteDm).toHaveBeenCalledWith(CHANNEL, 'conv', 'm2');
    expect(marked()).toHaveLength(1);
    expect(out.success).toBe(true);
    expect(Number.isNaN(Date.parse(out.deletedAt))).toBe(false);
  });

  it('a message without aliases is one call, as before', async () => {
    const c = build();
    script.item = dm({ platform: 'telegram', platformItemId: 'm1' });
    await del(c);
    expect(c.adapter.deleteDm).toHaveBeenCalledTimes(1);
    expect(marked()).toHaveLength(1);
  });

  it('one part failing keeps the row, remembers what went, and says how many', async () => {
    const c = build({
      deleteDm: jest.fn((_ch, _conv, id: string) =>
        id === 'm2' ? Promise.reject(new Error('boom')) : Promise.resolve(true),
      ),
    });
    const e = await refusal(del(c));
    expect(e).toBeInstanceOf(InboxSendError);
    expect(e.getStatus()).toBe(502);
    expect(messageOf(e)).toBe('Deleted 2 of 3 parts; try again.');
    // Every part was tried, not just up to the failure.
    expect(c.adapter.deleteDm).toHaveBeenCalledTimes(3);
    expect(marked()).toHaveLength(0);
    expect(updates).toHaveLength(1);
    const meta = render(updates[0].set.metadata);
    expect(JSON.parse(meta.params[0] as string)).toEqual({
      deletedPartIds: ['m1', 'm3'],
    });
    expect(c.emitter.emit).not.toHaveBeenCalled();
  });

  it('a retry deletes only the parts still there, then marks the row', async () => {
    const c = build();
    script.item = dm({
      platform: 'telegram',
      platformItemId: 'm1',
      metadata: { platformAliases: ['m2', 'm3'], deletedPartIds: ['m1', 'm3'] },
    });
    await del(c);
    expect(c.adapter.deleteDm).toHaveBeenCalledTimes(1);
    expect(c.adapter.deleteDm).toHaveBeenCalledWith(CHANNEL, 'conv', 'm2');
    expect(marked()).toHaveLength(1);
  });

  it('a retry that still fails counts the earlier parts', async () => {
    const c = build({
      deleteDm: jest.fn(() => Promise.reject(new Error('no'))),
    });
    script.item = dm({
      platform: 'telegram',
      platformItemId: 'm1',
      metadata: { platformAliases: ['m2', 'm3'], deletedPartIds: ['m1'] },
    });
    const e = await refusal(del(c));
    expect(messageOf(e)).toBe('Deleted 1 of 3 parts; try again.');
    expect(marked()).toHaveLength(0);
  });

  it.each([
    ['telegram', tgError('deleteMessage', 'message to delete not found')],
    ['telegram', tgError('deleteMessage', 'MESSAGE_ID_INVALID')],
    ['discord', discordError(10008, 404, 'Unknown Message')],
  ])(
    'a part already gone from %s counts as deleted, so a retry finishes',
    async (platform, err) => {
      const c = build({
        deleteDm: jest.fn((_ch, _conv, id: string) =>
          id === 'm2' ? Promise.reject(err) : Promise.resolve(true),
        ),
      });
      script.item = dm({
        platform,
        platformItemId: 'm1',
        metadata: { platformAliases: ['m2', 'm3'], deletedPartIds: ['m1'] },
      });
      const out = await del(c);
      expect(out.success).toBe(true);
      expect(c.adapter.deleteDm).toHaveBeenCalledTimes(2);
      expect(marked()).toHaveLength(1);
    },
  );

  it('a Telegram refusal that is not "gone" still fails the part', async () => {
    const c = build({
      deleteDm: jest.fn((_ch, _conv, id: string) =>
        id === 'm2'
          ? Promise.reject(
              tgError('deleteMessage', "message can't be deleted for everyone"),
            )
          : Promise.resolve(true),
      ),
    });
    const e = await refusal(del(c));
    expect(messageOf(e)).toBe('Deleted 2 of 3 parts; try again.');
    expect(marked()).toHaveLength(0);
  });

  it('nothing deleted keeps the platform refusal, as before', async () => {
    const c = build({
      deleteDm: jest.fn(() => Promise.reject(new Error('too old to delete'))),
    });
    const e = await refusal(del(c));
    expect(e).toBeInstanceOf(BadRequestException);
    expect(messageOf(e)).toBe('Platform refused delete: too old to delete');
    expect(updates).toHaveLength(0);
  });
});
