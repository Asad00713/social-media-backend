import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../../drizzle/schema';
import type { DbType } from '../../drizzle/db';
import { conversationIdOf } from '../repositories/delivery-status.repository';
import {
  InboxReactionsService,
  normalizeReactionEmoji,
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
    for (const e of ['👍', '❤', '❤️', '🤣', '🏳️‍🌈', '👨‍👩‍👧‍👦', '1️⃣', '🇵🇰']) {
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

describe('reactionUpdate SQL', () => {
  const build = (over: Partial<Parameters<typeof reactionUpdate>[1]> = {}) =>
    reactionUpdate(mockDb, {
      channelId: 7,
      targetPlatformItemId: 'wamid.T',
      actorKey: '923001234567',
      emoji: '👍',
      ...over,
    }).toSQL();

  it('is one UPDATE scoped to the channel, DMs, the id or an alias, and live rows', () => {
    const { sql, params } = build();
    expect(sql.startsWith('update "inbox_items"')).toBe(true);
    expect(sql).toContain('"inbox_items"."channel_id" = $');
    expect(sql).toContain('"inbox_items"."type" = $');
    expect(sql).toContain('"inbox_items"."platform_item_id" = $');
    expect(sql).toContain(
      `"inbox_items"."metadata"->'platformAliases' @> jsonb_build_array(`,
    );
    expect(sql).toContain(`("inbox_items"."metadata"->>'deletedAt') IS NULL`);
    expect(sql).toContain('returning');
    expect(params).toEqual(
      expect.arrayContaining([7, 'dm', 'wamid.T', '923001234567', '👍']),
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

  it('scopes to the conversation only when one is given', () => {
    expect(build().sql).not.toContain('"inbox_items"."conversation_id"');
    const scoped = build({ conversationId: '555' });
    expect(scoped.sql).toContain('"inbox_items"."conversation_id" = $');
    expect(scoped.params).toContain('555');
  });
});

describe('InboxReactionsService', () => {
  const realtime = { timelineAppended: jest.fn() };
  let returned: unknown[];
  let selected: unknown[];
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
      from: () => ({ where: () => Promise.resolve(selected) }),
    })),
  };
  const svc = new InboxReactionsService(db as never, realtime as never);

  beforeEach(() => {
    jest.clearAllMocks();
    returned = [];
    selected = [];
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
    await svc.notifyChanged(7, 'nope');
    expect(realtime.timelineAppended).not.toHaveBeenCalled();
  });
});
