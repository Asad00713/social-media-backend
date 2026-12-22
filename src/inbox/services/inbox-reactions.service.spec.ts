import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../../drizzle/schema';
import type { DbType } from '../../drizzle/db';
import { conversationIdOf } from '../repositories/delivery-status.repository';
import {
  conversationReactionWrite,
  InboxReactionsService,
  normalizeReactionEmoji,
  reactionTargetQuery,
  reactionUpdate,
} from './inbox-reactions.service';

jest.mock('../repositories/delivery-status.repository', () => ({
  conversationIdOf: jest.fn(),
}));
const convOf = conversationIdOf as jest.MockedFunction<typeof conversationIdOf>;

/** A drizzle instance with no connection: builds SQL, runs nothing. */
const mockDb = drizzle.mock({ schema }) as unknown as DbType;

describe('normalizeReactionEmoji', () => {
  it('turns WhatsApp code point text into the character', () => {
    expect(normalizeReactionEmoji('U+1F44D')).toBe('👍');
    expect(normalizeReactionEmoji('u+1f602')).toBe('😂');
  });

  it('joins several code points into one emoji', () => {
    expect(normalizeReactionEmoji('U+2764 U+FE0F')).toBe('❤️');
    expect(normalizeReactionEmoji('U+1F44D U+1F3FD')).toBe('👍🏽');
  });

  it('passes real emoji characters through', () => {
    for (const e of [
      '👍',
      '❤',
      '❤️',
      '🤣',
      '🏳️‍🌈',
      '👨‍👩‍👧‍👦',
      '1️⃣',
      '🇵🇰',
      'ℹ️', // U+2139 is a letter by Unicode category, still an emoji
      '👨🏽‍👩🏽‍👧🏽‍👦🏽', // 19 UTF-16 units
    ]) {
      expect(normalizeReactionEmoji(e)).toBe(e);
    }
    expect(normalizeReactionEmoji('  🙏 ')).toBe('🙏');
  });

  it('reads nothing, null and blank text as a removal', () => {
    expect(normalizeReactionEmoji(null)).toBeNull();
    expect(normalizeReactionEmoji(undefined)).toBeNull();
    expect(normalizeReactionEmoji('')).toBeNull();
    expect(normalizeReactionEmoji('   ')).toBeNull();
  });

  it('refuses junk, so it can never remove a reaction', () => {
    for (const junk of [
      'hello',
      'like',
      '42',
      'U+D83D', // a lone surrogate
      'U+110000', // past the last code point
      'U+0041', // the letter A
      '<:party:123456789>',
      '\uD83D', // a lone surrogate, as a character
      '👍👍', // two emoji: one reaction is one emoji
      '👍'.repeat(20),
      12,
      {},
      [],
      true,
    ]) {
      expect(normalizeReactionEmoji(junk)).toBeUndefined();
    }
  });
});

describe('reactionTargetQuery SQL', () => {
  const build = (by: 'id' | 'alias', conversationId?: string) =>
    reactionTargetQuery(
      mockDb,
      { channelId: 7, platformItemId: 'wamid.T', conversationId },
      by,
    ).toSQL();

  it('looks the row up by the exact unique key first, with no alias OR', () => {
    const { sql, params } = build('id');
    expect(sql.startsWith('select "id" from "inbox_items"')).toBe(true);
    expect(sql).toContain('"inbox_items"."channel_id" = $');
    expect(sql).toContain('"inbox_items"."type" = $');
    expect(sql).toContain('"inbox_items"."platform_item_id" = $');
    // An OR with the jsonb alias test cannot use (channel_id, platform_item_id).
    expect(sql).not.toContain('platformAliases');
    expect(sql).not.toMatch(/\bor\b/i);
    expect(params).toEqual(expect.arrayContaining([7, 'dm', 'wamid.T']));
  });

  it('the alias lookup is its own query, for when the id missed', () => {
    const { sql, params } = build('alias');
    expect(sql).toContain('"inbox_items"."channel_id" = $');
    expect(sql).toContain('"inbox_items"."type" = $');
    expect(sql).toContain(
      `"inbox_items"."metadata"->'platformAliases' @> jsonb_build_array(`,
    );
    expect(sql).not.toContain('"inbox_items"."platform_item_id"');
    expect(params).toContain('wamid.T');
  });

  it('scopes to the conversation only when one is given', () => {
    for (const by of ['id', 'alias'] as const) {
      expect(build(by).sql).not.toContain('"inbox_items"."conversation_id"');
      const scoped = build(by, '555');
      expect(scoped.sql).toContain('"inbox_items"."conversation_id" = $');
      expect(scoped.params).toContain('555');
    }
  });
});

describe('reactionUpdate SQL', () => {
  const build = (over: Partial<Parameters<typeof reactionUpdate>[1]> = {}) =>
    reactionUpdate(mockDb, {
      rowIds: ['row-1'],
      actorKey: '923001234567',
      emoji: '👍',
      ...over,
    }).toSQL();

  it('is one UPDATE of the resolved row ids, live rows only', () => {
    const { sql, params } = build();
    expect(sql.startsWith('update "inbox_items"')).toBe(true);
    expect(sql).toContain('"inbox_items"."id" in ($');
    // The row was found already: no platform id or alias test here.
    expect(sql).not.toContain('"inbox_items"."platform_item_id"');
    expect(sql).not.toContain('platformAliases');
    expect(sql).toContain(`("inbox_items"."metadata"->>'deletedAt') IS NULL`);
    expect(sql).toContain('returning');
    expect(params).toEqual(
      expect.arrayContaining(['row-1', '923001234567', '👍']),
    );
  });

  it('merges the actor into the stored map in SQL, not from a read', () => {
    const { sql } = build();
    expect(sql).toContain(
      `jsonb_set(coalesce("inbox_items"."metadata", '{}'::jsonb), '{reactions}'`,
    );
    expect(sql).toContain('|| jsonb_build_object(');
    // Only a real change matches, so RETURNING lists changed rows only.
    expect(sql).toContain('IS DISTINCT FROM');
  });

  it('a removal deletes only that actor key, and drops an emptied map', () => {
    const { sql } = build({ emoji: null });
    expect(sql).toContain(`- $`);
    expect(sql).toContain(`- 'reactions'`);
    expect(sql).not.toContain('jsonb_build_object');
    // Nothing to remove → no row matches.
    expect(sql).toContain(`->'reactions'->>$`);
    expect(sql).toContain('IS NOT NULL');
  });

  it('a conditional removal matches only while the stored emoji is that one', () => {
    const { sql, params } = build({ emoji: null, onlyIfCurrent: '❤️' });
    expect(sql).not.toContain('IS NOT NULL');
    expect(params).toContain('❤️');
  });
});

describe('conversationReactionWrite SQL', () => {
  const dialect = (
    mockDb as unknown as {
      dialect: {
        sqlToQuery: (s: unknown) => { sql: string; params: unknown[] };
      };
    }
  ).dialect;
  const build = (
    over: Partial<Parameters<typeof conversationReactionWrite>[0]> = {},
  ) =>
    dialect.sqlToQuery(
      conversationReactionWrite({
        workspaceId: 'ws',
        threadKey: '7:a:b',
        itemIds: ['row-1'],
        actorKey: '923001234567',
        emoji: '👍',
        ...over,
      }),
    );
  const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

  it('a set records the reaction on the thread row, never the unread count', () => {
    const { sql, params } = build();
    const q = flat(sql);
    expect(q.startsWith('UPDATE inbox_conversations c SET')).toBe(true);
    expect(q).toContain("last_reaction_at = date_trunc('milliseconds', now())");
    for (const col of [
      'last_reaction_emoji',
      'last_reaction_from_me',
      'last_reaction_actor_label',
      'last_reaction_item_id',
      'last_reaction_actor_key',
    ]) {
      expect(q).toContain(`${col} =`);
    }
    expect(q).toContain('c.workspace_id = $');
    expect(q).toContain('c.thread_key = $');
    expect(q).toContain('RETURNING c.id');
    // A reaction never makes a chat unread; last_activity_at is generated.
    expect(q).not.toContain('unread_count');
    expect(q).not.toMatch(/last_activity_at\s*=/);
    expect(params).toEqual(
      expect.arrayContaining(['ws', '7:a:b', 'row-1', '923001234567', '👍']),
    );
  });

  it("someone else's reaction takes their name from their latest message in the thread", () => {
    const q = flat(build().sql);
    expect(q).toContain('FROM inbox_items i');
    expect(q).toContain('i.author_platform_id = $');
    expect(q).toContain('NOT i.from_me');
  });

  it('our own reaction has no name: the client says "You"', () => {
    const { sql, params } = build({ actorKey: 'me' });
    const q = flat(sql);
    expect(q).toContain('last_reaction_actor_label = NULL');
    expect(q).not.toContain('FROM inbox_items');
    expect(q).toContain('last_reaction_from_me = true');
    expect(params).toContain('me');
  });

  it("a removal clears only that actor's reaction on that message", () => {
    const { sql, params } = build({ emoji: null, itemIds: ['r1', 'r2'] });
    const q = flat(sql);
    expect(q).toContain('last_reaction_at = NULL');
    expect(q).toContain('last_reaction_emoji = NULL');
    expect(q).toContain('last_reaction_item_id = NULL');
    expect(q).toContain('last_reaction_actor_key = NULL');
    expect(q).toContain('c.last_reaction_item_id IN ($');
    expect(q).toContain('c.last_reaction_actor_key = $');
    expect(q).not.toContain('unread_count');
    expect(params).toEqual(
      expect.arrayContaining(['r1', 'r2', '923001234567']),
    );
  });
});

describe('InboxReactionsService', () => {
  const realtime = {
    timelineAppended: jest.fn(),
    conversationChanged: jest.fn(),
    countsChanged: jest.fn(),
  };
  // What the conversation write returns (the list row it changed).
  let listRows: unknown[];
  let returned: unknown[];
  let selected: unknown[];
  // What the next select calls return, in order, before `selected`.
  let selectQueue: unknown[][];
  let setArg: unknown;
  const db = {
    update: jest.fn(() => ({
      set: (s: unknown) => {
        setArg = s;
        return {
          where: () => ({ returning: () => Promise.resolve(returned) }),
        };
      },
    })),
    select: jest.fn(() => ({
      from: () => ({
        where: () =>
          Promise.resolve(
            selectQueue.length > 0 ? selectQueue.shift() : selected,
          ),
      }),
    })),
    execute: jest.fn(() => Promise.resolve({ rows: listRows })),
  };
  const svc = new InboxReactionsService(db as never, realtime as never);

  beforeEach(() => {
    jest.clearAllMocks();
    returned = [];
    // The target lookup finds the row by its id.
    selected = [{ id: 'r1' }];
    selectQueue = [];
    listRows = [];
    setArg = undefined;
    convOf.mockResolvedValue('conv-1');
  });

  it('emits one entry-less timeline refresh for the changed row', async () => {
    returned = [{ id: 'r1', workspaceId: 'ws', threadKey: '7:a:b' }];
    await expect(
      svc.applyReaction({
        channelId: 7,
        targetPlatformItemId: 'wamid.T',
        actorKey: 'me',
        emoji: 'U+1F44D',
      }),
    ).resolves.toBe(true);
    expect(convOf).toHaveBeenCalledWith(db, {
      workspaceId: 'ws',
      threadKey: '7:a:b',
    });
    expect(realtime.timelineAppended).toHaveBeenCalledTimes(1);
    expect(realtime.timelineAppended).toHaveBeenCalledWith(
      'ws',
      'conv-1',
      null,
      null,
    );
  });

  it('writes the normalised character, not the code point text', async () => {
    returned = [{ id: 'r1', workspaceId: 'ws', threadKey: 't' }];
    await svc.applyReaction({
      channelId: 7,
      targetPlatformItemId: 'wamid.T',
      actorKey: 'me',
      emoji: 'U+1F44D',
    });
    const dialect = (
      mockDb as unknown as {
        dialect: { sqlToQuery: (s: unknown) => { params: unknown[] } };
      }
    ).dialect;
    const { params } = dialect.sqlToQuery(
      (setArg as { metadata: unknown }).metadata,
    );
    expect(params).toContain('👍');
    expect(params).not.toContain('U+1F44D');
  });

  it('an exact id hit updates that row and never runs the alias lookup', async () => {
    returned = [{ id: 'r1', workspaceId: 'ws', threadKey: 't' }];
    await expect(
      svc.applyReaction({
        channelId: 7,
        targetPlatformItemId: 'wamid.T',
        actorKey: 'u1',
        emoji: '👍',
      }),
    ).resolves.toBe(true);
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(db.update).toHaveBeenCalledTimes(1);
  });

  it('a miss on the id tries the aliases, then updates that row', async () => {
    selectQueue = [[], [{ id: 'r2' }]];
    returned = [{ id: 'r2', workspaceId: 'ws', threadKey: 't' }];
    await expect(
      svc.applyReaction({
        channelId: 7,
        targetPlatformItemId: 'wamid.T2',
        actorKey: 'u1',
        emoji: '👍',
      }),
    ).resolves.toBe(true);
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(db.update).toHaveBeenCalledTimes(1);
  });

  it('a message we never stored (both lookups miss) runs no UPDATE', async () => {
    selected = [];
    await expect(
      svc.applyReaction({
        channelId: 7,
        targetPlatformItemId: 'nope',
        actorKey: 'u1',
        emoji: '👍',
      }),
    ).resolves.toBe(false);
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('nothing changed (unknown, deleted or same reaction) → false, no emit', async () => {
    returned = [];
    await expect(
      svc.applyReaction({
        channelId: 7,
        targetPlatformItemId: 'nope',
        actorKey: 'u1',
        emoji: '👍',
      }),
    ).resolves.toBe(false);
    expect(realtime.timelineAppended).not.toHaveBeenCalled();
  });

  it('junk emoji changes nothing and never reaches the database', async () => {
    await expect(
      svc.applyReaction({
        channelId: 7,
        targetPlatformItemId: 'wamid.T',
        actorKey: 'u1',
        emoji: 'hello',
      }),
    ).resolves.toBe(false);
    expect(db.update).not.toHaveBeenCalled();
  });

  it.each([['hello'], ['<:party:1>'], [''], ['   ']])(
    'an unreadable onlyIfCurrent (%j) never clears: false, no query',
    async (onlyIfCurrent) => {
      returned = [{ id: 'r1', workspaceId: 'ws', threadKey: 't' }];
      await expect(
        svc.applyReaction({
          channelId: 7,
          targetPlatformItemId: 'wamid.T',
          actorKey: 'u1',
          emoji: null,
          onlyIfCurrent,
        }),
      ).resolves.toBe(false);
      expect(db.update).not.toHaveBeenCalled();
      expect(realtime.timelineAppended).not.toHaveBeenCalled();
    },
  );

  it('no target id or actor → false, no query', async () => {
    for (const over of [{ targetPlatformItemId: '' }, { actorKey: '' }]) {
      await expect(
        svc.applyReaction({
          channelId: 7,
          targetPlatformItemId: 'x',
          actorKey: 'u1',
          emoji: '👍',
          ...over,
        }),
      ).resolves.toBe(false);
    }
    expect(db.update).not.toHaveBeenCalled();
  });

  it('a row without a conversation yet emits nothing', async () => {
    returned = [{ id: 'r1', workspaceId: 'ws', threadKey: 't' }];
    convOf.mockResolvedValue(null);
    await expect(
      svc.applyReaction({
        channelId: 7,
        targetPlatformItemId: 'x',
        actorKey: 'u1',
        emoji: null,
      }),
    ).resolves.toBe(true);
    expect(realtime.timelineAppended).not.toHaveBeenCalled();
  });

  it('a change updates the list row once per thread and tells the list', async () => {
    returned = [
      { id: 'r1', workspaceId: 'ws', threadKey: 't' },
      { id: 'r2', workspaceId: 'ws', threadKey: 't' },
    ];
    listRows = [{ id: 'conv-1' }];
    await svc.applyReaction({
      channelId: 7,
      targetPlatformItemId: 'wamid.T',
      actorKey: 'me',
      emoji: '👍',
    });
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(realtime.conversationChanged).toHaveBeenCalledWith('ws', 'conv-1');
    expect(realtime.countsChanged).toHaveBeenCalledWith('ws');
    expect(realtime.timelineAppended).toHaveBeenCalledTimes(1);
  });

  it('a removal that was not the shown reaction leaves the list alone', async () => {
    returned = [{ id: 'r1', workspaceId: 'ws', threadKey: 't' }];
    listRows = [];
    await svc.applyReaction({
      channelId: 7,
      targetPlatformItemId: 'wamid.T',
      actorKey: 'u1',
      emoji: null,
    });
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(realtime.conversationChanged).not.toHaveBeenCalled();
    expect(realtime.countsChanged).not.toHaveBeenCalled();
    // The open chat still refetches its bubbles.
    expect(realtime.timelineAppended).toHaveBeenCalledTimes(1);
  });

  it('nothing changed → no list write', async () => {
    returned = [];
    await svc.applyReaction({
      channelId: 7,
      targetPlatformItemId: 'wamid.T',
      actorKey: 'u1',
      emoji: '👍',
    });
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('notifyChanged (an edit) never writes the list row', async () => {
    selected = [{ id: 'r1', workspaceId: 'ws', threadKey: 't1' }];
    await svc.notifyChanged(7, '42');
    expect(db.execute).not.toHaveBeenCalled();
    expect(realtime.conversationChanged).not.toHaveBeenCalled();
  });

  it('notifyChanged emits once per conversation of the found rows', async () => {
    selected = [
      { id: 'r1', workspaceId: 'ws', threadKey: 't1' },
      { id: 'r2', workspaceId: 'ws', threadKey: 't1' },
      { id: 'r3', workspaceId: 'ws', threadKey: null },
    ];
    await svc.notifyChanged(7, '42');
    expect(convOf).toHaveBeenCalledTimes(1);
    expect(realtime.timelineAppended).toHaveBeenCalledTimes(1);
  });

  it('notifyChanged for an unknown message emits nothing', async () => {
    selected = [];
    await svc.notifyChanged(7, 'nope');
    expect(realtime.timelineAppended).not.toHaveBeenCalled();
  });
});
