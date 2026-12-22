// A reaction in the conversation list (WhatsApp: react to an old message and
// the chat jumps to the top, reading "You reacted 😂 to: …"), against a real,
// LOCAL Postgres (PLANNER_DB_TESTS=1, --runInBand). Every case runs in a
// transaction that is rolled back.
//
// Inside that transaction now() is the transaction's start, so every message
// is seeded relative to the wall clock: older ones in the past, a "later"
// message a minute ahead.

import type { PoolClient } from 'pg';
import type { DbType } from '../../drizzle/db';
import {
  describeInboxDb,
  seedChannel,
  seedItem,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';
import type { ListConversationsQueryDto } from '../conversations/dto/list-conversations.query';
import { ConversationListService } from '../conversations/services/conversation-list.service';
import { ConversationPresenter } from '../conversations/services/conversation-presenter.service';
import { ConversationSyncService } from '../conversations/services/conversation-sync.service';
import { InboxReactionsService } from './inbox-reactions.service';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const CUSTOMER = '15550177';

const rt = () => ({
  conversationChanged: jest.fn(),
  conversationRemoved: jest.fn(),
  countsChanged: jest.fn(),
  timelineAppended: jest.fn(),
});

interface ReactionCols {
  last_reaction_emoji: string | null;
  last_reaction_from_me: boolean | null;
  last_reaction_actor_label: string | null;
  last_reaction_item_id: string | null;
  last_reaction_actor_key: string | null;
  reacted_at_set: boolean;
  activity_is_message: boolean;
  activity_is_reaction: boolean;
  unread_count: number;
}

async function colsOf(
  client: PoolClient,
  conversationId: string,
): Promise<ReactionCols> {
  const r = await client.query<ReactionCols>(
    `SELECT last_reaction_emoji, last_reaction_from_me,
            last_reaction_actor_label, last_reaction_item_id,
            last_reaction_actor_key,
            last_reaction_at IS NOT NULL AS reacted_at_set,
            last_activity_at = last_message_at AS activity_is_message,
            last_activity_at = last_reaction_at AS activity_is_reaction,
            unread_count
       FROM inbox_conversations WHERE id = $1`,
    [conversationId],
  );
  return r.rows[0];
}

async function world(db: DbType, client: PoolClient) {
  const { workspaceId, ownerId } = await seedWorkspace(client);
  const channelId = await seedChannel(client, workspaceId, 'whatsapp');
  const realtime = rt();
  const sync = new ConversationSyncService(db, realtime as never);
  const reactions = new InboxReactionsService(db, realtime as never);
  const list = new ConversationListService(db, new ConversationPresenter(db));
  const base = {
    workspaceId,
    channelId,
    platform: 'whatsapp',
    type: 'dm' as const,
  };

  // Chat A: an older chat with an unread message from Maya.
  const old = await seedItem(client, {
    ...base,
    conversationId: `1010:${CUSTOMER}`,
    platformItemId: 'wamid.OLD',
    text: 'see you at 5',
    authorDisplayName: 'Maya',
    authorHandle: '+15550177',
    authorPlatformId: CUSTOMER,
    platformCreatedAt: new Date(Date.now() - 2 * DAY),
  });
  // Chat B: a newer chat.
  const newer = await seedItem(client, {
    ...base,
    conversationId: '1010:15550999',
    platformItemId: 'wamid.NEW',
    text: 'newer chat',
    authorDisplayName: 'Omar',
    authorPlatformId: '15550999',
    platformCreatedAt: new Date(Date.now() - DAY),
  });
  const a = await sync.syncThread(workspaceId, old.threadKey!);
  const b = await sync.syncThread(workspaceId, newer.threadKey!);
  realtime.conversationChanged.mockClear();
  realtime.countsChanged.mockClear();

  const react = (actorKey: string, emoji: string | null) =>
    reactions.applyReaction({
      channelId,
      targetPlatformItemId: 'wamid.OLD',
      actorKey,
      emoji,
    });
  const rows = async () =>
    (
      await list.list(workspaceId, ownerId, {
        view: 'all',
      } as ListConversationsQueryDto)
    ).rows;

  return {
    workspaceId,
    channelId,
    base,
    old,
    sync,
    realtime,
    react,
    rows,
    a: a.conversationId!,
    b: b.conversationId!,
  };
}

describeInboxDb('A reaction in the conversation list x Postgres', () => {
  it('our reaction on an older chat: recorded, unread kept, the chat moves to the top', () =>
    withInboxDb(async (db, client) => {
      const w = await world(db, client);
      expect((await w.rows()).map((r) => r.id)).toEqual([w.b, w.a]);
      expect((await colsOf(client, w.a)).unread_count).toBe(1);

      expect(await w.react('me', '😂')).toBe(true);

      const c = await colsOf(client, w.a);
      expect(c).toMatchObject({
        last_reaction_emoji: '😂',
        last_reaction_from_me: true,
        last_reaction_actor_label: null,
        last_reaction_item_id: w.old.id,
        last_reaction_actor_key: 'me',
        reacted_at_set: true,
        activity_is_reaction: true,
        activity_is_message: false,
        // A reaction never makes a chat unread, nor reads it.
        unread_count: 1,
      });
      expect(w.realtime.conversationChanged).toHaveBeenCalledWith(
        w.workspaceId,
        w.a,
      );
      expect(w.realtime.countsChanged).toHaveBeenCalledWith(w.workspaceId);

      const rows = await w.rows();
      expect(rows.map((r) => r.id)).toEqual([w.a, w.b]);
      const row = rows[0];
      expect(row.snippet).toEqual({
        authorLabel: null,
        text: 'see you at 5',
        fromMe: true,
        attachment: null,
        reaction: {
          emoji: '😂',
          targetText: 'see you at 5',
          targetAttachment: null,
        },
      });
      expect(row.unreadCount).toBe(1);
      // The time label follows the reaction (newer than the chat's message).
      expect(new Date(row.lastMessageAt).getTime()).toBeGreaterThan(
        Date.now() - 2 * DAY + MIN,
      );
    }));

  it('a message stored after the reaction ends it: snippet and columns', () =>
    withInboxDb(async (db, client) => {
      const w = await world(db, client);
      await w.react('me', '😂');
      const later = new Date(Date.now() + MIN);
      const msg = await seedItem(client, {
        ...w.base,
        conversationId: `1010:${CUSTOMER}`,
        platformItemId: 'wamid.LATER',
        text: 'thanks!',
        authorDisplayName: 'Maya',
        authorPlatformId: CUSTOMER,
        platformCreatedAt: later,
      });
      // One transaction gives both the same now(): store it a second later.
      await client.query(
        `UPDATE inbox_items SET created_at = now() + interval '1 second'
          WHERE id = $1`,
        [msg.id],
      );
      await w.sync.syncThread(w.workspaceId, msg.threadKey!);

      const c = await colsOf(client, w.a);
      expect(c).toMatchObject({
        last_reaction_emoji: null,
        last_reaction_from_me: null,
        last_reaction_actor_label: null,
        last_reaction_item_id: null,
        last_reaction_actor_key: null,
        reacted_at_set: false,
        activity_is_message: true,
      });
      const row = (await w.rows()).find((r) => r.id === w.a)!;
      expect(row.snippet).not.toHaveProperty('reaction');
      expect(row.snippet.text).toBe('thanks!');
      expect(row.lastMessageAt).toBe(later.toISOString());
    }));

  it('removing the shown reaction clears it; the chat goes back to its message time', () =>
    withInboxDb(async (db, client) => {
      const w = await world(db, client);
      await w.react('me', '😂');
      w.realtime.conversationChanged.mockClear();

      expect(await w.react('me', null)).toBe(true);
      expect(await colsOf(client, w.a)).toMatchObject({
        last_reaction_emoji: null,
        last_reaction_from_me: null,
        last_reaction_actor_label: null,
        last_reaction_item_id: null,
        last_reaction_actor_key: null,
        reacted_at_set: false,
        activity_is_message: true,
        unread_count: 1,
      });
      expect(w.realtime.conversationChanged).toHaveBeenCalledWith(
        w.workspaceId,
        w.a,
      );
      const rows = await w.rows();
      expect(rows.map((r) => r.id)).toEqual([w.b, w.a]);
      expect(rows[1].snippet).not.toHaveProperty('reaction');
    }));

  it("a second actor's reaction replaces the first; removing the first then changes nothing", () =>
    withInboxDb(async (db, client) => {
      const w = await world(db, client);
      await w.react('me', '👍');
      await w.react(CUSTOMER, '❤️');

      expect(await colsOf(client, w.a)).toMatchObject({
        last_reaction_emoji: '❤️',
        last_reaction_from_me: false,
        // Their name, from their own message in the thread.
        last_reaction_actor_label: 'Maya',
        last_reaction_actor_key: CUSTOMER,
      });

      w.realtime.conversationChanged.mockClear();
      expect(await w.react('me', null)).toBe(true);
      expect(await colsOf(client, w.a)).toMatchObject({
        last_reaction_emoji: '❤️',
        last_reaction_actor_key: CUSTOMER,
      });
      expect(w.realtime.conversationChanged).not.toHaveBeenCalled();

      const row = (await w.rows())[0];
      expect(row.id).toBe(w.a);
      expect(row.snippet).toMatchObject({
        authorLabel: 'Maya',
        fromMe: false,
        reaction: { emoji: '❤️', targetText: 'see you at 5' },
      });
    }));

  it('a reaction on a photo names the photo; a deleted target shows no reaction', () =>
    withInboxDb(async (db, client) => {
      const w = await world(db, client);
      await seedItem(client, {
        ...w.base,
        conversationId: `1010:${CUSTOMER}`,
        platformItemId: 'wamid.PIC',
        text: null,
        authorPlatformId: CUSTOMER,
        platformCreatedAt: new Date(Date.now() - 2 * DAY + MIN),
        metadata: {
          attachments: [{ kind: 'image', url: 'https://x.test/p.jpg' }],
        },
      });
      await w.sync.syncThread(w.workspaceId, w.old.threadKey!);
      const reactions = new InboxReactionsService(db, rt() as never);
      await reactions.applyReaction({
        channelId: w.channelId,
        targetPlatformItemId: 'wamid.PIC',
        actorKey: 'me',
        emoji: '🔥',
      });
      let row = (await w.rows())[0];
      expect(row.snippet).toEqual({
        authorLabel: null,
        text: '',
        fromMe: true,
        attachment: 'image',
        reaction: { emoji: '🔥', targetText: '', targetAttachment: 'image' },
      });

      await client.query(
        `UPDATE inbox_items
            SET metadata = metadata || jsonb_build_object('deletedAt', now()::text)
          WHERE platform_item_id = 'wamid.PIC'`,
      );
      row = (await w.rows()).find((r) => r.id === w.a)!;
      expect(row.snippet).not.toHaveProperty('reaction');
    }));

  it('keyset paging over a reacted chat: no duplicate, no gap', () =>
    withInboxDb(async (db, client) => {
      const w = await world(db, client);
      await w.react('me', '😂');
      const { ownerId } = (
        await client.query<{ ownerId: string }>(
          `SELECT owner_id AS "ownerId" FROM workspace WHERE id = $1`,
          [w.workspaceId],
        )
      ).rows[0];
      const list = new ConversationListService(
        db,
        new ConversationPresenter(db),
      );
      const page1 = await list.list(w.workspaceId, ownerId, {
        view: 'all',
        limit: 1,
      } as ListConversationsQueryDto);
      expect(page1.rows.map((r) => r.id)).toEqual([w.a]);
      const page2 = await list.list(w.workspaceId, ownerId, {
        view: 'all',
        limit: 1,
        cursor: page1.nextCursor!,
      } as ListConversationsQueryDto);
      expect(page2.rows.map((r) => r.id)).toEqual([w.b]);
      expect(page2.nextCursor).toBeNull();
    }));
});
