import { sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import type { DbType } from '../../../drizzle/db';
import {
  describeInboxDb,
  seedChannel,
  seedItem,
  seedMember,
  seedWorkspace,
  withInboxDb,
} from '../../testing/inbox-db';
import { ConversationSyncService } from './conversation-sync.service';

const T0 = new Date('2026-10-26T10:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

interface Fakes {
  conversationChanged: jest.Mock;
  conversationRemoved: jest.Mock;
  countsChanged: jest.Mock;
  timelineAppended: jest.Mock;
}

function build(db: DbType): { service: ConversationSyncService; rt: Fakes } {
  const rt: Fakes = {
    conversationChanged: jest.fn(),
    conversationRemoved: jest.fn(),
    countsChanged: jest.fn(),
    timelineAppended: jest.fn(),
  };
  return { service: new ConversationSyncService(db, rt as never), rt };
}

interface ConvRow {
  id: string;
  channel_id: number;
  last_message_at: Date;
  reply_window_closes_at: Date | null;
  archived_at: Date | null;
  search_text: string;
  [column: string]: unknown;
}

async function conv(
  client: PoolClient,
  workspaceId: string,
  threadKey: string,
): Promise<ConvRow | undefined> {
  const r = await client.query<ConvRow>(
    `SELECT * FROM inbox_conversations WHERE workspace_id = $1 AND thread_key = $2`,
    [workspaceId, threadKey],
  );
  return r.rows[0];
}

const queryText = (call: unknown[]): string => {
  const first = call[0];
  return typeof first === 'string'
    ? first
    : String((first as { text?: string }).text ?? '');
};

describeInboxDb('ConversationSyncService.syncThread', () => {
  it('turns one inbound IG dm into an open conversation', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const item = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        text: 'hello there',
        authorHandle: 'maya',
        authorDisplayName: 'Maya K',
        authorPlatformId: 'ig-77',
        platformCreatedAt: T0,
      });
      await client.query(
        `UPDATE inbox_items SET author_avatar_url = 'https://a/maya.png' WHERE id = $1`,
        [item.id],
      );
      const { service } = build(db);
      const res = await service.syncThread(workspaceId, item.threadKey!);

      expect(res).toMatchObject({
        created: true,
        removed: false,
        status: 'open',
      });
      const c = (await conv(client, workspaceId, item.threadKey!))!;
      expect(c).toMatchObject({
        id: res.conversationId,
        kind: 'dm',
        platform: 'instagram',
        status: 'open',
        unread_count: 1,
        item_count: 1,
        last_snippet: 'hello there',
        last_author_label: 'Maya K',
        last_from_me: false,
        participant_handle: 'maya',
        participant_name: 'Maya K',
        participant_avatar_url: 'https://a/maya.png',
        participant_platform_id: 'ig-77',
        title: 'Maya K',
        archived_at: null,
      });
      expect(c.channel_id).toBe(ch);
      expect(c.last_message_at.getTime()).toBe(T0.getTime());
      expect(c.reply_window_closes_at!.getTime()).toBe(
        T0.getTime() + 24 * 3600_000,
      );
      expect(c.search_text).toBe('maya k maya k maya hello there');
    }));

  it('folds 400 inbound comments on one post into one conversation', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      await client.query(
        `INSERT INTO inbox_items
           (workspace_id, channel_id, platform, type, platform_item_id,
            platform_post_id, status, text, author_handle, platform_created_at,
            metadata)
         SELECT $1, $2, 'instagram', 'comment', 'c-' || g, 'p1', 'unread',
                'hi ' || g, 'u' || g, $3::timestamptz + (g || ' seconds')::interval,
                $4::jsonb
           FROM generate_series(1, 400) g`,
        [
          workspaceId,
          ch,
          T0,
          JSON.stringify({
            post: { caption: 'Launch day', thumbnailUrl: 'https://t/1.png' },
          }),
        ],
      );
      const { service } = build(db);
      await service.syncThread(workspaceId, `${ch}:p1`);
      const all = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM inbox_conversations WHERE workspace_id = $1`,
        [workspaceId],
      );
      expect(all.rows[0].n).toBe(1);
      const c = (await conv(client, workspaceId, `${ch}:p1`))!;
      expect(c).toMatchObject({
        kind: 'comment_thread',
        unread_count: 400,
        item_count: 400,
        title: 'Launch day',
        thumbnail_url: 'https://t/1.png',
        participant_handle: null,
        participant_name: null,
        reply_window_closes_at: null,
        last_snippet: 'hi 400',
      });
    }));

  it('keeps the caption as title when the latest row is our reply without a snapshot (D2)', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'comment',
        platformPostId: 'p1',
        text: 'first',
        authorHandle: 'zed',
        platformCreatedAt: T0,
        metadata: {
          post: { caption: 'Launch day', thumbnailUrl: 'https://t/1.png' },
        },
      });
      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'comment',
        platformPostId: 'p1',
        fromMe: true,
        authoredByUserId: ownerId,
        text: 'thanks!',
        platformCreatedAt: at(5),
      });
      const { service } = build(db);
      await service.syncThread(workspaceId, `${ch}:p1`);
      const c = (await conv(client, workspaceId, `${ch}:p1`))!;
      expect(c).toMatchObject({
        title: 'Launch day',
        thumbnail_url: 'https://t/1.png',
        last_snippet: 'thanks!',
        last_from_me: true,
      });
    }));

  it('an authored reply leaves the thread open, and a newer inbound does not count as a reopen', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const inbound = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        text: 'help',
        authorHandle: 'maya',
        platformCreatedAt: T0,
      });
      const key = inbound.threadKey!;
      const { service } = build(db);
      await service.syncThread(workspaceId, key);

      await client.query(
        `UPDATE inbox_items SET replied_at = $2 WHERE id = $1`,
        [inbound.id, at(1)],
      );
      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        fromMe: true,
        authoredByUserId: ownerId,
        text: 'on it',
        platformCreatedAt: at(1),
      });
      const replied = await service.syncThread(workspaceId, key, {
        kind: 'outbound',
        userId: ownerId,
        at: at(1),
      });
      expect(replied).toMatchObject({ reopened: false, status: 'open' });
      expect(replied).not.toHaveProperty('markedDone');
      expect(await conv(client, workspaceId, key)).toMatchObject({
        status: 'open',
        done_via: null,
        done_by_user_id: null,
        done_at: null,
        last_from_me: true,
      });

      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        text: 'thanks, one more thing',
        authorHandle: 'maya',
        platformCreatedAt: at(60),
      });
      const again = await service.syncThread(workspaceId, key);
      expect(again).toMatchObject({ reopened: false, status: 'open' });
      expect(await conv(client, workspaceId, key)).toMatchObject({
        status: 'open',
        done_via: null,
        done_by_user_id: null,
        unread_count: 2,
        last_from_me: false,
      });
    }));

  it('keeps the customer as title and participant when we replied last', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const inbound = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        text: 'help',
        authorHandle: 'maya',
        authorDisplayName: 'Maya K',
        authorPlatformId: 'ig-77',
        platformCreatedAt: T0,
      });
      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        fromMe: true,
        authoredByUserId: ownerId,
        authorHandle: 'ourbrand',
        authorDisplayName: 'Our Brand',
        authorPlatformId: 'ig-us',
        text: 'on it',
        platformCreatedAt: at(1),
      });
      const { service } = build(db);
      await service.syncThread(workspaceId, inbound.threadKey!);
      expect(await conv(client, workspaceId, inbound.threadKey!)).toMatchObject(
        {
          title: 'Maya K',
          participant_handle: 'maya',
          participant_name: 'Maya K',
          participant_platform_id: 'ig-77',
          last_from_me: true,
          last_snippet: 'on it',
        },
      );
    }));

  it('does not treat our own authored reply as a platform reply (stays open, no done_via)', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const inbound = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        text: 'help',
        authorHandle: 'maya',
        platformCreatedAt: T0,
      });
      const key = inbound.threadKey!;
      const { service } = build(db);
      await service.syncThread(workspaceId, key);
      await client.query(
        `UPDATE inbox_items SET replied_at = $2 WHERE id = $1`,
        [inbound.id, at(1)],
      );
      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        fromMe: true,
        authoredByUserId: ownerId,
        text: 'checking, will follow up',
        platformCreatedAt: at(1),
      });
      const res = await service.syncThread(workspaceId, key, {
        kind: 'outbound',
        userId: ownerId,
        at: at(1),
      });
      expect(res.status).toBe('open');
      expect(await conv(client, workspaceId, key)).toMatchObject({
        status: 'open',
        done_via: null,
        done_by_user_id: null,
        done_at: null,
      });
    }));

  it('a new thread with no visible inbound lands open, authored or not, and leaves the done columns null', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const teammate = await seedMember(client, workspaceId, 'MEMBER');
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const authored = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr-started',
        fromMe: true,
        authoredByUserId: teammate,
        status: 'replied',
        text: 'hi, a question',
        platformCreatedAt: at(1),
      });
      const native = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr-native',
        fromMe: true,
        status: 'replied',
        text: 'sent from the app',
        platformCreatedAt: at(2),
      });
      const { service } = build(db);
      await service.syncThread(workspaceId, authored.threadKey!);
      await service.syncThread(workspaceId, native.threadKey!);

      const a = (await conv(client, workspaceId, authored.threadKey!))!;
      expect(a).toMatchObject({
        status: 'open',
        done_via: null,
        done_by_user_id: null,
        done_at: null,
        last_from_me: true,
      });
      const n = (await conv(client, workspaceId, native.threadKey!))!;
      expect(n).toMatchObject({
        status: 'open',
        done_via: null,
        done_by_user_id: null,
        done_at: null,
        last_from_me: true,
      });
    }));

  it('a platform-side reply leaves a thread with a hidden unanswered comment open, and the hidden comment is not unread', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'threads');
      const base = {
        workspaceId,
        channelId: ch,
        platform: 'threads',
        type: 'comment' as const,
        platformPostId: 'p1',
      };
      await seedItem(client, {
        ...base,
        text: 'answered',
        authorHandle: 'a',
        repliedAt: at(2),
        platformCreatedAt: T0,
      });
      const hidden = await seedItem(client, {
        ...base,
        text: 'spam',
        authorHandle: 'b',
        platformCreatedAt: at(1),
      });
      await client.query(
        `UPDATE inbox_items SET is_hidden = true WHERE id = $1`,
        [hidden.id],
      );
      await seedItem(client, {
        ...base,
        fromMe: true,
        text: 'platform-side reply',
        platformCreatedAt: at(2),
      });
      const { service } = build(db);
      const res = await service.syncThread(workspaceId, `${ch}:p1`);
      expect(res.status).toBe('open');
      expect(await conv(client, workspaceId, `${ch}:p1`)).toMatchObject({
        status: 'open',
        done_via: null,
        done_at: null,
        unread_count: 1,
      });
    }));

  it('a hidden inbound does not count as unread or inbound activity and never wakes a Later-until-reply thread', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const inbound = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr-h',
        text: 'help',
        authorHandle: 'maya',
        status: 'replied',
        repliedAt: at(1),
        platformCreatedAt: T0,
      });
      const key = inbound.threadKey!;
      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr-h',
        fromMe: true,
        authoredByUserId: ownerId,
        text: 'on it',
        platformCreatedAt: at(1),
      });
      const { service } = build(db);
      await service.syncThread(workspaceId, key, {
        kind: 'outbound',
        userId: ownerId,
        at: at(1),
      });
      await service.syncThread(workspaceId, key, {
        kind: 'manual',
        userId: ownerId,
        status: 'later',
        laterUntilReply: true,
      });
      const before = await conv(client, workspaceId, key);
      expect(before).toMatchObject({
        status: 'later',
        later_until_reply: true,
        unread_count: 0,
      });

      const spam = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr-h',
        text: 'buy followers',
        authorHandle: 'spammer',
        platformCreatedAt: at(60),
      });
      await client.query(
        `UPDATE inbox_items SET is_hidden = true WHERE id = $1`,
        [spam.id],
      );
      const res = await service.syncThread(workspaceId, key);
      expect(res).toMatchObject({ reopened: false, status: 'later' });
      const after = await conv(client, workspaceId, key);
      expect(after).toMatchObject({
        status: 'later',
        later_until_reply: true,
        unread_count: 0,
      });
      expect(after!.last_inbound_at).toEqual(before!.last_inbound_at);
    }));

  it.each(['a note', 'an assignee', 'a pending scheduled reply'] as const)(
    'never deletes an emptied conversation that still has %s attached',
    (what) =>
      withInboxDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const mate = await seedMember(client, workspaceId, 'MEMBER');
        const ch = await seedChannel(client, workspaceId, 'threads');
        const item = await seedItem(client, {
          workspaceId,
          channelId: ch,
          platform: 'threads',
          type: 'mention',
          platformItemId: 'm7',
          text: 'hey',
          authorHandle: 'zed',
          platformCreatedAt: T0,
        });
        const key = item.threadKey!;
        const { service, rt } = build(db);
        const created = await service.syncThread(workspaceId, key);
        if (what === 'a note') {
          await client.query(
            `INSERT INTO inbox_notes (conversation_id, workspace_id, author_user_id, body)
             VALUES ($1, $2, $3, 'context')`,
            [created.conversationId, workspaceId, ownerId],
          );
        } else if (what === 'an assignee') {
          await client.query(
            `UPDATE inbox_conversations SET assignee_user_id = $2 WHERE id = $1`,
            [created.conversationId, mate],
          );
        } else {
          await client.query(
            `INSERT INTO scheduled_inbox_messages
               (workspace_id, channel_id, type, thread_key, text, scheduled_at,
                status, inbox_conversation_id, created_by_user_id)
             VALUES ($1, $2, 'comment', $3, 'later', $4, 'pending', $5, $6)`,
            [workspaceId, ch, key, at(120), created.conversationId, ownerId],
          );
        }
        await client.query(`DELETE FROM inbox_items WHERE id = $1`, [item.id]);
        rt.conversationRemoved.mockClear();

        const res = await service.syncThread(workspaceId, key);

        expect(res.removed).toBe(false);
        const kept = await conv(client, workspaceId, key);
        expect(kept).toBeDefined();
        expect(rt.conversationRemoved).not.toHaveBeenCalled();
        // C1: nothing derived from the vanished items survives, and the row
        // leaves the lists (the realtime flush announces an archived row as
        // removed).
        expect(kept).toMatchObject({
          last_snippet: null,
          last_author_label: null,
          title: null,
          participant_handle: null,
          participant_name: null,
          search_text: '',
          unread_count: 0,
          item_count: 0,
        });
        expect(kept!.archived_at).not.toBeNull();
        expect(rt.conversationChanged).toHaveBeenCalledWith(
          workspaceId,
          created.conversationId,
        );
      }),
  );

  it('rekey carries the assignment over, so the emptied old conversation can go', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const mate = await seedMember(client, workspaceId, 'MEMBER');
      const ch = await seedChannel(client, workspaceId, 'threads');
      const fromKey = `${ch}:mention:m7`;
      const toKey = `${ch}:p9`;
      const mention = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'threads',
        type: 'mention',
        platformItemId: 'm7',
        text: 'hey',
        authorHandle: 'zed',
        platformCreatedAt: at(10),
      });
      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'threads',
        type: 'comment',
        platformPostId: 'p9',
        text: 'older',
        authorHandle: 'amy',
        platformCreatedAt: T0,
      });
      const { service } = build(db);
      const from = await service.syncThread(workspaceId, fromKey);
      await service.syncThread(workspaceId, toKey);
      await client.query(
        `UPDATE inbox_conversations
            SET assignee_user_id = $2, assigned_by_user_id = $2, assigned_at = $3
          WHERE id = $1`,
        [from.conversationId, mate, at(11)],
      );
      await client.query(
        `UPDATE inbox_items SET type = 'comment', platform_post_id = 'p9' WHERE id = $1`,
        [mention.id],
      );
      await service.rekey(workspaceId, fromKey, toKey);

      expect(await conv(client, workspaceId, fromKey)).toBeUndefined();
      expect(await conv(client, workspaceId, toKey)).toMatchObject({
        assignee_user_id: mate,
        assigned_by_user_id: mate,
      });
    }));

  it('a hidden inbound DM never becomes the participant, title or snippet while a visible one exists', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const base = {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm' as const,
        conversationId: 'thr-hp',
      };
      const real = await seedItem(client, {
        ...base,
        text: 'real question',
        authorHandle: 'maya',
        authorDisplayName: 'Maya',
        platformCreatedAt: T0,
      });
      const spam = await seedItem(client, {
        ...base,
        text: 'buy followers',
        authorHandle: 'spammer',
        authorDisplayName: 'Spammer',
        platformCreatedAt: at(5),
      });
      await client.query(
        `UPDATE inbox_items SET is_hidden = true WHERE id = $1`,
        [spam.id],
      );
      const { service } = build(db);
      await service.syncThread(workspaceId, real.threadKey!);
      expect(await conv(client, workspaceId, real.threadKey!)).toMatchObject({
        participant_handle: 'maya',
        participant_name: 'Maya',
        title: 'Maya',
        last_snippet: 'real question',
      });
    }));

  it('a thread whose every row is hidden still syncs (falls back to the hidden rows)', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const spam = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr-allhidden',
        text: 'buy followers',
        authorHandle: 'spammer',
        platformCreatedAt: T0,
      });
      await client.query(
        `UPDATE inbox_items SET is_hidden = true WHERE id = $1`,
        [spam.id],
      );
      const { service } = build(db);
      const res = await service.syncThread(workspaceId, spam.threadKey!);
      expect(res.conversationId).not.toBeNull();
    }));

  it('sets archived_at when every item is archived and clears it on a new unarchived inbound', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const archivedAt = at(30);
      const a = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        text: 'a',
        platformCreatedAt: T0,
        archivedAt,
      });
      const key = a.threadKey!;
      const { service, rt } = build(db);
      const res = await service.syncThread(workspaceId, key);
      const c = (await conv(client, workspaceId, key))!;
      expect(c.archived_at!.getTime()).toBe(archivedAt.getTime());
      expect(rt.conversationChanged).toHaveBeenCalledWith(
        workspaceId,
        res.conversationId,
      );

      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        text: 'b',
        platformCreatedAt: at(40),
      });
      await service.syncThread(workspaceId, key);
      expect((await conv(client, workspaceId, key))!.archived_at).toBeNull();
    }));

  it('deletes the conversation once no item is left and announces the removal', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const a = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        text: 'a',
        platformCreatedAt: T0,
      });
      const key = a.threadKey!;
      const { service, rt } = build(db);
      const created = await service.syncThread(workspaceId, key);
      await client.query(`DELETE FROM inbox_items WHERE id = $1`, [a.id]);
      rt.countsChanged.mockClear();

      const res = await service.syncThread(workspaceId, key);
      expect(res).toMatchObject({
        removed: true,
        conversationId: created.conversationId,
      });
      expect(await conv(client, workspaceId, key)).toBeUndefined();
      expect(rt.conversationRemoved).toHaveBeenCalledWith(
        workspaceId,
        created.conversationId,
      );
      expect(rt.countsChanged).toHaveBeenCalledWith(workspaceId);
    }));

  it('is a no-op the second time (all columns but updated_at)', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const a = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        text: 'a',
        authorHandle: 'maya',
        platformCreatedAt: T0,
      });
      const key = a.threadKey!;
      const { service } = build(db);
      await service.syncThread(workspaceId, key);
      const first = { ...(await conv(client, workspaceId, key))! };
      const second = await service.syncThread(workspaceId, key);
      const after = { ...(await conv(client, workspaceId, key))! };
      delete first.updated_at;
      delete after.updated_at;
      expect(after).toEqual(first);
      expect(second.created).toBe(false);
    }));

  it('takes the thread advisory lock as the first statement of its transaction', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const a = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        text: 'a',
        platformCreatedAt: T0,
      });
      const { service } = build(db);
      const spy = jest.spyOn(client, 'query');
      await service.syncThread(workspaceId, a.threadKey!);
      const texts = spy.mock.calls.map((c) => queryText(c).toLowerCase());
      const sp = texts.findIndex((t) => t.includes('savepoint'));
      expect(sp).toBeGreaterThanOrEqual(0);
      expect(texts[sp + 1]).toContain('pg_advisory_xact_lock');
      // The lock key mixes in the workspace id and the thread key.
      const lockCall = JSON.stringify(spy.mock.calls[sp + 1]);
      expect(lockCall).toContain(workspaceId);
      expect(lockCall).toContain(a.threadKey!);
      spy.mockRestore();
    }));

  it('rolls back its own writes when a statement fails mid-transaction', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const a = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        text: 'a',
        platformCreatedAt: T0,
      });
      const key = a.threadKey!;
      const { service } = build(db);
      await service.syncThread(workspaceId, key);
      const before = { ...(await conv(client, workspaceId, key))! };

      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr1',
        text: 'newer',
        platformCreatedAt: at(5),
      });
      const real = client.query.bind(client) as (...a: unknown[]) => unknown;
      const spy = jest.spyOn(client, 'query').mockImplementation(((
        ...args: unknown[]
      ) => {
        if (queryText(args).includes('INSERT INTO inbox_conversations')) {
          return Promise.reject(new Error('boom'));
        }
        return real(...args);
      }) as never);
      // drizzle wraps the driver error as the cause of a "Failed query".
      await expect(service.syncThread(workspaceId, key)).rejects.toMatchObject({
        cause: { message: 'boom' },
      });
      spy.mockRestore();
      expect(await conv(client, workspaceId, key)).toEqual(before);
    }));
});

describeInboxDb(
  'ConversationSyncService.syncThread — Discord channel titles',
  () => {
    const discordItem = (
      workspaceId: string,
      channelId: number,
      conversationId: string,
      minutes: number,
      metadata: Record<string, unknown>,
      author: { handle: string; name: string; id: string } = {
        handle: 'asad',
        name: 'Asad',
        id: 'u-asad',
      },
    ) => ({
      workspaceId,
      channelId,
      platform: 'discord',
      type: 'dm' as const,
      conversationId,
      text: `msg ${minutes}`,
      authorHandle: author.handle,
      authorDisplayName: author.name,
      authorPlatformId: author.id,
      platformCreatedAt: at(minutes),
      metadata,
    });

    it('titles a guild conversation by the latest item carrying names; participant stays the person', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'discord', {
          accountName: 'Acme Bot',
        });
        await seedItem(
          client,
          discordItem(workspaceId, ch, 'c1', 0, {
            guildId: 'g1',
            channelName: 'old-name',
            guildName: 'Acme',
          }),
        );
        await seedItem(
          client,
          discordItem(
            workspaceId,
            ch,
            'c1',
            1,
            { guildId: 'g1', channelName: 'general', guildName: 'Acme' },
            { handle: 'maya', name: 'Maya', id: 'u-maya' },
          ),
        );
        // Newer, but without names: it must not blank the title.
        const last = await seedItem(
          client,
          discordItem(workspaceId, ch, 'c1', 2, { guildId: 'g1' }),
        );
        const key = last.threadKey!;
        const { service } = build(db);
        await service.syncThread(workspaceId, key);
        const c = (await conv(client, workspaceId, key))!;
        expect(c).toMatchObject({
          title: '#general · Acme',
          participant_name: 'Asad',
          participant_handle: 'asad',
          participant_platform_id: 'u-asad',
          last_author_label: 'Asad',
        });
        expect(c.search_text).toContain('#general · acme');

        // A refresh changes nothing (idempotent).
        const first = { ...c };
        await service.syncThread(workspaceId, key);
        const after = { ...(await conv(client, workspaceId, key))! };
        delete first.updated_at;
        delete after.updated_at;
        expect(after).toEqual(first);
      }));

    it('falls back to the channel account name for the server when the channel name is known', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'discord', {
          accountName: 'Acme Bot',
        });
        const named = await seedItem(
          client,
          discordItem(workspaceId, ch, 'c1', 0, {
            guildId: 'g1',
            channelName: 'general',
          }),
        );
        const { service } = build(db);
        await service.syncThread(workspaceId, named.threadKey!);
        expect((await conv(client, workspaceId, named.threadKey!))!.title).toBe(
          '#general · Acme Bot',
        );
      }));

    it('a guild conversation with no channel name keeps the person name, never the bare server', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'discord', {
          accountName: 'Acme Bot',
        });
        // An item stored before names were kept: guildId only.
        const bare = await seedItem(
          client,
          discordItem(workspaceId, ch, 'c2', 0, { guildId: 'g1' }),
        );
        // A guild name but no channel name.
        const serverOnly = await seedItem(
          client,
          discordItem(workspaceId, ch, 'c3', 0, {
            guildId: 'g1',
            guildName: 'Acme',
          }),
        );
        const { service } = build(db);
        await service.syncThread(workspaceId, bare.threadKey!);
        await service.syncThread(workspaceId, serverOnly.threadKey!);
        for (const key of [bare.threadKey!, serverOnly.threadKey!]) {
          expect(await conv(client, workspaceId, key)).toMatchObject({
            title: 'Asad',
            participant_name: 'Asad',
          });
        }
      }));

    it('a Discord DM (no guildId) and an old item keep the person name', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'discord', {
          accountName: 'Acme Bot',
        });
        const dm = await seedItem(
          client,
          discordItem(workspaceId, ch, 'd1', 0, {
            guildId: null,
            channelName: null,
            guildName: null,
          }),
        );
        const old = await seedItem(
          client,
          discordItem(workspaceId, ch, 'o1', 0, {}),
        );
        const { service } = build(db);
        await service.syncThread(workspaceId, dm.threadKey!);
        await service.syncThread(workspaceId, old.threadKey!);
        for (const key of [dm.threadKey!, old.threadKey!]) {
          expect(await conv(client, workspaceId, key)).toMatchObject({
            title: 'Asad',
            participant_name: 'Asad',
          });
        }
      }));

    it('a DM opened by /ask (guildId + source slash:ask) keeps the person name', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'discord', {
          accountName: 'Acme Bot',
        });
        await seedItem(
          client,
          discordItem(workspaceId, ch, 'dm-ask', 0, {
            guildId: 'g1',
            source: 'slash:ask',
          }),
        );
        const later = await seedItem(
          client,
          discordItem(workspaceId, ch, 'dm-ask', 1, {
            guildId: null,
            channelName: null,
            guildName: null,
          }),
        );
        const { service } = build(db);
        await service.syncThread(workspaceId, later.threadKey!);
        expect(await conv(client, workspaceId, later.threadKey!)).toMatchObject(
          { title: 'Asad', participant_name: 'Asad' },
        );
      }));

    it('never applies to another platform carrying the same keys', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'instagram', {
          accountName: 'Acme IG',
        });
        const item = await seedItem(client, {
          ...discordItem(workspaceId, ch, 'i1', 0, {
            guildId: 'g1',
            channelName: 'general',
            guildName: 'Acme',
          }),
          platform: 'instagram',
        });
        const { service } = build(db);
        await service.syncThread(workspaceId, item.threadKey!);
        expect((await conv(client, workspaceId, item.threadKey!))!.title).toBe(
          'Asad',
        );
      }));
  },
);

describeInboxDb('ConversationSyncService.rekey', () => {
  it('moves notes and pending scheduled replies to the target and drops the emptied conversation', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const mate = await seedMember(client, workspaceId, 'MEMBER');
      const ch = await seedChannel(client, workspaceId, 'threads');
      const fromKey = `${ch}:mention:m7`;
      const toKey = `${ch}:p9`;

      const mention = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'threads',
        type: 'mention',
        platformItemId: 'm7',
        text: 'hey @us',
        authorHandle: 'zed',
        platformCreatedAt: at(10),
      });
      expect(mention.threadKey).toBe(fromKey);
      // An existing conversation for the target, with its own triage state.
      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'threads',
        type: 'comment',
        platformPostId: 'p9',
        text: 'older comment',
        authorHandle: 'amy',
        platformCreatedAt: T0,
      });
      const { service } = build(db);
      const from = await service.syncThread(workspaceId, fromKey);
      const to = await service.syncThread(workspaceId, toKey);
      await client.query(
        `UPDATE inbox_conversations
            SET status = 'later', later_until = $2, assignee_user_id = $3
          WHERE id = $1`,
        [to.conversationId, at(60 * 24 * 30), mate],
      );
      await client.query(
        `INSERT INTO inbox_notes (conversation_id, workspace_id, author_user_id, body)
         VALUES ($1, $2, $3, 'context')`,
        [from.conversationId, workspaceId, ownerId],
      );
      await client.query(
        `INSERT INTO scheduled_inbox_messages
           (workspace_id, channel_id, type, thread_key, text, scheduled_at,
            status, inbox_conversation_id, created_by_user_id)
         VALUES ($1, $2, 'comment', $3, 'later reply', $4, 'pending', $5, $6)`,
        [workspaceId, ch, fromKey, at(120), from.conversationId, ownerId],
      );

      // The mention turns out to be a comment on post p9.
      await client.query(
        `UPDATE inbox_items
            SET type = 'comment', platform_post_id = 'p9'
          WHERE id = $1`,
        [mention.id],
      );
      await service.rekey(workspaceId, fromKey, toKey);

      expect(await conv(client, workspaceId, fromKey)).toBeUndefined();
      const target = (await conv(client, workspaceId, toKey))!;
      expect(target.id).toBe(to.conversationId);
      expect(target).toMatchObject({
        status: 'later',
        assignee_user_id: mate,
        item_count: 2,
      });
      const notes = await client.query<{ conversation_id: string }>(
        `SELECT conversation_id FROM inbox_notes WHERE workspace_id = $1`,
        [workspaceId],
      );
      expect(notes.rows.map((r) => r.conversation_id)).toEqual([
        to.conversationId,
      ]);
      const sched = await client.query(
        `SELECT inbox_conversation_id, thread_key FROM scheduled_inbox_messages
          WHERE workspace_id = $1`,
        [workspaceId],
      );
      expect(sched.rows).toEqual([
        { inbox_conversation_id: to.conversationId, thread_key: toKey },
      ]);
    }));

  it('creates the target conversation when it did not exist yet', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'threads');
      const fromKey = `${ch}:mention:m7`;
      const toKey = `${ch}:p9`;
      const mention = await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'threads',
        type: 'mention',
        platformItemId: 'm7',
        text: 'hey',
        platformCreatedAt: T0,
      });
      const { service } = build(db);
      const from = await service.syncThread(workspaceId, fromKey);
      await client.query(
        `INSERT INTO inbox_notes (conversation_id, workspace_id, author_user_id, body)
         VALUES ($1, $2, $3, 'context')`,
        [from.conversationId, workspaceId, ownerId],
      );
      await client.query(
        `UPDATE inbox_items SET type = 'comment', platform_post_id = 'p9' WHERE id = $1`,
        [mention.id],
      );
      await service.rekey(workspaceId, fromKey, toKey);
      const target = (await conv(client, workspaceId, toKey))!;
      expect(target.kind).toBe('comment_thread');
      const notes = await client.query<{ conversation_id: string }>(
        `SELECT conversation_id FROM inbox_notes WHERE workspace_id = $1`,
        [workspaceId],
      );
      expect(notes.rows[0].conversation_id).toBe(target.id);
    }));
});

describeInboxDb('ConversationSyncService.syncThread — imported history', () => {
  const imported = { imported: true };
  const DAY_MS = 24 * 60 * 60 * 1000;

  const wa = (
    workspaceId: string,
    ch: number,
    over: Record<string, unknown>,
  ) => ({
    workspaceId,
    channelId: ch,
    platform: 'whatsapp',
    type: 'dm' as const,
    conversationId: 'pn1:4915100',
    authorHandle: 'maya',
    platformCreatedAt: T0,
    ...over,
  });

  it('an imported-only thread is created open with no unread, inbound or window', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      const inbound = await seedItem(
        client,
        wa(workspaceId, ch, {
          status: 'done',
          text: 'old question',
          platformCreatedAt: T0,
          metadata: imported,
        }),
      );
      await seedItem(
        client,
        wa(workspaceId, ch, {
          fromMe: true,
          status: 'done',
          text: 'old answer',
          platformCreatedAt: at(5),
          metadata: imported,
        }),
      );
      const { service } = build(db);
      const r = await service.syncThread(workspaceId, inbound.threadKey!);
      expect(r).toMatchObject({
        created: true,
        reopened: false,
        status: 'open',
      });
      const c = (await conv(client, workspaceId, inbound.threadKey!))!;
      expect(c).toMatchObject({
        status: 'open',
        later_until_reply: false,
        unread_count: 0,
        last_inbound_at: null,
        reply_window_closes_at: null,
        item_count: 2,
      });
      expect(c.later_until).toBeNull();
      expect(c.last_message_at).toEqual(at(5));
    }));

  it('an imported inbound never counts as unread or last inbound beside a live one', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      const live = await seedItem(
        client,
        wa(workspaceId, ch, {
          status: 'unread',
          text: 'live',
          platformCreatedAt: at(120),
        }),
      );
      // A hand-made worst case: an imported row that claims to be unread.
      await seedItem(
        client,
        wa(workspaceId, ch, {
          status: 'unread',
          text: 'imported',
          platformCreatedAt: at(60),
          metadata: imported,
        }),
      );
      const { service } = build(db);
      await service.syncThread(workspaceId, live.threadKey!);
      const c = (await conv(client, workspaceId, live.threadKey!))!;
      expect(c).toMatchObject({ status: 'open', unread_count: 1 });
      expect(c.last_inbound_at).toEqual(at(120));
      expect(c.reply_window_closes_at).toEqual(
        new Date(at(120).getTime() + DAY_MS),
      );
    }));

  it('an imported inbound dated later does not bring a Later-until-reply conversation back', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      const inbound = await seedItem(
        client,
        wa(workspaceId, ch, { text: 'help', platformCreatedAt: T0 }),
      );
      const key = inbound.threadKey!;
      const { service } = build(db);
      await service.syncThread(workspaceId, key);
      // The live inbound was answered, so its item is 'replied' (not the seed
      // default 'unread') and carries replied_at: unread_count is 0 before.
      await client.query(
        `UPDATE inbox_items SET replied_at = $2, status = 'replied' WHERE id = $1`,
        [inbound.id, at(1)],
      );
      await seedItem(
        client,
        wa(workspaceId, ch, {
          fromMe: true,
          authoredByUserId: ownerId,
          text: 'on it',
          platformCreatedAt: at(1),
        }),
      );
      await service.syncThread(workspaceId, key, {
        kind: 'outbound',
        userId: ownerId,
        at: at(1),
      });
      await service.syncThread(workspaceId, key, {
        kind: 'manual',
        userId: ownerId,
        status: 'later',
        laterUntilReply: true,
      });
      expect(await conv(client, workspaceId, key)).toMatchObject({
        status: 'later',
        later_until_reply: true,
        unread_count: 0,
      });

      // The imported inbound is 'unread' and newer than the stored
      // last_inbound_at: only the NOT_IMPORTED filters keep it out of the
      // facts (a newer inbound is what wakes Later-until-reply).
      await seedItem(
        client,
        wa(workspaceId, ch, {
          status: 'unread',
          text: 'older history, dated later',
          platformCreatedAt: at(120),
          metadata: imported,
        }),
      );
      const r = await service.syncThread(workspaceId, key);
      expect(r).toMatchObject({ reopened: false, status: 'later' });
      const c = (await conv(client, workspaceId, key))!;
      expect(c).toMatchObject({
        status: 'later',
        later_until_reply: true,
        unread_count: 0,
      });
      expect(c.last_inbound_at).toEqual(T0);
    }));

  it('an imported outbound neither answers nor moves an unanswered live inbound', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      const inbound = await seedItem(
        client,
        wa(workspaceId, ch, { text: 'question', platformCreatedAt: T0 }),
      );
      const key = inbound.threadKey!;
      const { service } = build(db);
      await service.syncThread(workspaceId, key);

      await seedItem(
        client,
        wa(workspaceId, ch, {
          fromMe: true,
          status: 'done',
          text: 'echoed from the phone long ago',
          platformCreatedAt: at(30),
          metadata: imported,
        }),
      );
      const r = await service.syncThread(workspaceId, key);
      expect(r).toMatchObject({ reopened: false, status: 'open' });
      const c = (await conv(client, workspaceId, key))!;
      expect(c).toMatchObject({ status: 'open', unread_count: 1 });
      expect(c.last_inbound_at).toEqual(T0);
      expect(c.reply_window_closes_at).toEqual(new Date(T0.getTime() + DAY_MS));
    }));

  it('a later live inbound wakes an imported-only thread in Later-until-reply and opens the window', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      const old = await seedItem(
        client,
        wa(workspaceId, ch, {
          status: 'done',
          text: 'old',
          platformCreatedAt: T0,
          metadata: imported,
        }),
      );
      const key = old.threadKey!;
      const { service } = build(db);
      await service.syncThread(workspaceId, key);
      await service.syncThread(workspaceId, key, {
        kind: 'manual',
        userId: ownerId,
        status: 'later',
        laterUntilReply: true,
      });
      expect(await conv(client, workspaceId, key)).toMatchObject({
        status: 'later',
        later_until_reply: true,
        unread_count: 0,
        reply_window_closes_at: null,
      });

      await seedItem(
        client,
        wa(workspaceId, ch, {
          status: 'unread',
          text: 'hello again',
          platformCreatedAt: at(180),
        }),
      );
      const r = await service.syncThread(workspaceId, key);
      expect(r).toMatchObject({ reopened: true, status: 'open' });
      const c = (await conv(client, workspaceId, key))!;
      expect(c).toMatchObject({
        status: 'open',
        later_until_reply: false,
        unread_count: 1,
      });
      expect(c.reply_window_closes_at).toEqual(
        new Date(at(180).getTime() + DAY_MS),
      );
    }));
});

describeInboxDb(
  'ConversationSyncService.syncThread — a chat we started',
  () => {
    // Our first template to a new contact names its recipient; the customer's
    // own inbound row always wins once it arrives.
    const ours = (
      workspaceId: string,
      ch: number,
      recipient: Record<string, unknown> | undefined,
      over: Record<string, unknown> = {},
    ) => ({
      workspaceId,
      channelId: ch,
      platform: 'whatsapp',
      type: 'dm' as const,
      conversationId: 'pn1:923001234567',
      fromMe: true,
      status: 'done',
      text: 'Hi Pablo, your table is booked.',
      authorHandle: 'our-shop',
      authorDisplayName: 'Our Shop',
      platformCreatedAt: T0,
      metadata: recipient === undefined ? {} : { recipient },
      ...over,
    });

    it('an outbound-only thread is named by its recipient', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const sent = await seedItem(
          client,
          ours(workspaceId, ch, { handle: '+923001234567', name: 'Pablo' }),
        );
        await build(db).service.syncThread(workspaceId, sent.threadKey!);
        const c = (await conv(client, workspaceId, sent.threadKey!))!;
        expect(c).toMatchObject({
          participant_name: 'Pablo',
          participant_handle: '+923001234567',
          title: 'Pablo',
        });
        expect(c.search_text).toContain('pablo');
      }));

    it('a recipient with no name is titled by the number', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const sent = await seedItem(
          client,
          ours(workspaceId, ch, { handle: '+923001234567', name: null }),
        );
        await build(db).service.syncThread(workspaceId, sent.threadKey!);
        const c = (await conv(client, workspaceId, sent.threadKey!))!;
        expect(c).toMatchObject({
          participant_name: null,
          participant_handle: '+923001234567',
          title: '+923001234567',
        });
      }));

    it('the latest of our items naming a recipient is the one used; one without it never names the chat', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const sent = await seedItem(
          client,
          ours(workspaceId, ch, { handle: '+923001234567', name: 'Pablo' }),
        );
        await seedItem(
          client,
          ours(workspaceId, ch, undefined, { platformCreatedAt: at(5) }),
        );
        await build(db).service.syncThread(workspaceId, sent.threadKey!);
        const c = (await conv(client, workspaceId, sent.threadKey!))!;
        expect(c).toMatchObject({ participant_name: 'Pablo', title: 'Pablo' });
      }));

    it('after the customer writes back, their inbound row wins', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const sent = await seedItem(
          client,
          ours(workspaceId, ch, { handle: '+923001234567', name: 'Pablo' }),
        );
        const { service } = build(db);
        await service.syncThread(workspaceId, sent.threadKey!);
        await seedItem(client, {
          workspaceId,
          channelId: ch,
          platform: 'whatsapp',
          type: 'dm',
          conversationId: 'pn1:923001234567',
          text: 'Thanks!',
          authorHandle: '923001234567',
          authorDisplayName: 'Pablo M.',
          platformCreatedAt: at(10),
        });
        await service.syncThread(workspaceId, sent.threadKey!);
        const c = (await conv(client, workspaceId, sent.threadKey!))!;
        expect(c).toMatchObject({
          participant_name: 'Pablo M.',
          participant_handle: '923001234567',
          title: 'Pablo M.',
        });
      }));

    it('a recipient on an inbound row is ignored', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const sent = await seedItem(
          client,
          ours(
            workspaceId,
            ch,
            { handle: '+923001234567', name: 'Pablo' },
            { fromMe: false, authorHandle: null, authorDisplayName: null },
          ),
        );
        await build(db).service.syncThread(workspaceId, sent.threadKey!);
        const c = (await conv(client, workspaceId, sent.threadKey!))!;
        expect(c).toMatchObject({ participant_name: null, title: null });
      }));
  },
);

describeInboxDb('rollback harness (parked from Task 1)', () => {
  it('a nested error swallowed inside the harness still rolls back the outer writes', async () => {
    let workspaceId = '';
    await withInboxDb(async (db, client) => {
      ({ workspaceId } = await seedWorkspace(client));
      await client.query(`UPDATE workspace SET name = 'outer' WHERE id = $1`, [
        workspaceId,
      ]);
      await db
        .transaction(async (tx) => {
          await tx.execute(
            sql`UPDATE workspace SET name = 'inner' WHERE id = ${workspaceId}::uuid`,
          );
          throw new Error('inner failure');
        })
        .catch(() => undefined);
      const r = await client.query<{ name: string }>(
        `SELECT name FROM workspace WHERE id = $1`,
        [workspaceId],
      );
      // The savepoint rolled the inner write back; the outer write is intact...
      expect(r.rows[0].name).toBe('outer');
    });
    // ...until the harness itself rolls everything back.
    await withInboxDb(async (_db, client) => {
      const r = await client.query(`SELECT 1 FROM workspace WHERE id = $1`, [
        workspaceId,
      ]);
      expect(r.rowCount).toBe(0);
    });
  });

  it('rolls back writes made before an error thrown out of the harness', async () => {
    let workspaceId = '';
    await expect(
      withInboxDb(async (_db, client) => {
        ({ workspaceId } = await seedWorkspace(client));
        throw new Error('test body failed');
      }),
    ).rejects.toThrow('test body failed');
    await withInboxDb(async (_db, client) => {
      const r = await client.query(`SELECT 1 FROM workspace WHERE id = $1`, [
        workspaceId,
      ]);
      expect(r.rowCount).toBe(0);
    });
  });
});

describeInboxDb(
  'ConversationSyncService.syncThread — is_group and last attachment kind',
  () => {
    const dItem = (
      workspaceId: string,
      channelId: number,
      conversationId: string,
      minutes: number,
      metadata: Record<string, unknown>,
      platform = 'discord',
    ) => ({
      workspaceId,
      channelId,
      platform,
      type: 'dm' as const,
      conversationId,
      text: `msg ${minutes}`,
      authorHandle: 'asad',
      authorDisplayName: 'Asad',
      platformCreatedAt: at(minutes),
      metadata,
    });

    it('a Discord guild channel is a group; a DM, a /ask DM and another platform are not; a refresh changes nothing', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'discord');
        const ig = await seedChannel(client, workspaceId, 'instagram');
        const guild = await seedItem(
          client,
          dItem(workspaceId, ch, 'g', 0, { guildId: 'g1' }),
        );
        const dm = await seedItem(
          client,
          dItem(workspaceId, ch, 'd', 0, { guildId: null }),
        );
        const ask = await seedItem(
          client,
          dItem(workspaceId, ch, 'a', 0, {
            guildId: 'g1',
            source: 'slash:ask',
          }),
        );
        const other = await seedItem(
          client,
          dItem(workspaceId, ig, 'i', 0, { guildId: 'g1' }, 'instagram'),
        );
        const { service } = build(db);
        const expected: Array<[string, boolean]> = [
          [guild.threadKey!, true],
          [dm.threadKey!, false],
          [ask.threadKey!, false],
          [other.threadKey!, false],
        ];
        for (const [key] of expected)
          await service.syncThread(workspaceId, key);
        for (const [key, isGroup] of expected) {
          expect((await conv(client, workspaceId, key))!.is_group).toBe(
            isGroup,
          );
        }

        const first = {
          ...(await conv(client, workspaceId, guild.threadKey!))!,
        };
        await service.syncThread(workspaceId, guild.threadKey!);
        const after = {
          ...(await conv(client, workspaceId, guild.threadKey!))!,
        };
        delete first.updated_at;
        delete after.updated_at;
        expect(after).toEqual(first);
      }));

    it('writes the first valid attachment kind of the latest item, a media placeholder kind, else null', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const wa = (
          cid: string,
          min: number,
          metadata: Record<string, unknown>,
        ) =>
          seedItem(client, {
            ...dItem(workspaceId, ch, cid, min, metadata, 'whatsapp'),
            text: null,
          });
        // Older image, newer text: the latest decides.
        await wa('t', 0, {
          attachments: [{ kind: 'image', url: 'https://x/a.jpg' }],
        });
        const text = await seedItem(client, {
          ...dItem(workspaceId, ch, 't', 1, {}, 'whatsapp'),
          text: 'hello',
        });
        // An entry without a url and an unknown kind are skipped.
        const voice = await wa('v', 0, {
          attachments: [
            { kind: 'image' },
            { kind: 'sticker', url: 'https://x/s.webp' },
            { kind: 'voice', url: 'https://x/v.ogg' },
          ],
        });
        const placeholder = await wa('p', 0, {
          mediaPlaceholder: { kind: 'video' },
        });
        const bad = await wa('b', 0, { attachments: { kind: 'image' } });
        const { service } = build(db);
        const expected: Array<[string, string | null]> = [
          [text.threadKey!, null],
          [voice.threadKey!, 'voice'],
          [placeholder.threadKey!, 'video'],
          [bad.threadKey!, null],
        ];
        for (const [key] of expected)
          await service.syncThread(workspaceId, key);
        for (const [key, kind] of expected) {
          expect(
            (await conv(client, workspaceId, key))!.last_attachment_kind,
          ).toBe(kind);
        }

        // A newer image-only message moves the kind; a refresh keeps it.
        await wa('t', 2, {
          attachments: [{ kind: 'image', url: 'https://x/b.jpg' }],
        });
        await service.syncThread(workspaceId, text.threadKey!);
        await service.syncThread(workspaceId, text.threadKey!);
        expect(
          (await conv(client, workspaceId, text.threadKey!))!
            .last_attachment_kind,
        ).toBe('image');
      }));

    it('a deleted latest message is not a photo: its kept attachments give no kind', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'discord');
        const gone = await seedItem(client, {
          ...dItem(workspaceId, ch, 'x', 0, {
            deletedAt: '2026-12-19T10:00:00.000Z',
            attachments: [{ kind: 'image', url: 'https://x/a.jpg' }],
          }),
          text: '[deleted]',
        });
        const { service } = build(db);
        await service.syncThread(workspaceId, gone.threadKey!);
        expect(
          (await conv(client, workspaceId, gone.threadKey!))!
            .last_attachment_kind,
        ).toBeNull();
      }));
  },
);

describeInboxDb(
  'ConversationSyncService: avatar and the list reaction (0118)',
  () => {
    it('the avatar is the newest inbound one that has an avatar: a failed fetch never blanks it', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const base = {
          workspaceId,
          channelId: ch,
          platform: 'whatsapp',
          type: 'dm' as const,
          conversationId: '1010:15550177',
          authorPlatformId: '15550177',
        };
        const older = await seedItem(client, {
          ...base,
          text: 'a',
          platformCreatedAt: T0,
        });
        const middle = await seedItem(client, {
          ...base,
          text: 'b',
          platformCreatedAt: at(1),
        });
        await seedItem(client, {
          ...base,
          text: 'c',
          platformCreatedAt: at(2),
        });
        await client.query(
          `UPDATE inbox_items SET author_avatar_url = $2 WHERE id = $1`,
          [older.id, 'https://a/old.png'],
        );
        // The newest row's profile fetch failed: no avatar; the middle one is blank.
        await client.query(
          `UPDATE inbox_items SET author_avatar_url = '  ' WHERE id = $1`,
          [middle.id],
        );
        const key = older.threadKey!;
        const { service } = build(db);
        await service.syncThread(workspaceId, key);
        expect(
          (await conv(client, workspaceId, key))!.participant_avatar_url,
        ).toBe('https://a/old.png');

        await client.query(
          `UPDATE inbox_items SET author_avatar_url = $2 WHERE id = $1`,
          [middle.id, 'https://a/new.png'],
        );
        await service.syncThread(workspaceId, key);
        expect(
          (await conv(client, workspaceId, key))!.participant_avatar_url,
        ).toBe('https://a/new.png');
      }));

    it('a resync keeps the recorded reaction; an emptied thread kept for its notes drops it', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const item = await seedItem(client, {
          workspaceId,
          channelId: ch,
          platform: 'whatsapp',
          type: 'dm',
          conversationId: '1010:15550177',
          authorPlatformId: '15550177',
          authorDisplayName: 'Maya',
          text: 'hi',
          platformCreatedAt: T0,
        });
        // Inserted before the reaction, as in real life: a resync of it must
        // not read as a newer message.
        await client.query(
          `UPDATE inbox_items SET created_at = $2 WHERE id = $1`,
          [item.id, T0],
        );
        const key = item.threadKey!;
        const { service } = build(db);
        await service.syncThread(workspaceId, key);
        await client.query(
          `UPDATE inbox_conversations
            SET last_reaction_at = $3, last_reaction_emoji = '😂',
                last_reaction_from_me = false, last_reaction_actor_label = 'Maya',
                last_reaction_item_id = $4, last_reaction_actor_key = '15550177',
                assignee_user_id = $5
          WHERE workspace_id = $1 AND thread_key = $2`,
          [workspaceId, key, at(5), item.id, ownerId],
        );

        await service.syncThread(workspaceId, key);
        const kept = (await conv(client, workspaceId, key))!;
        expect(kept).toMatchObject({
          last_reaction_emoji: '😂',
          last_reaction_actor_label: 'Maya',
          last_reaction_item_id: item.id,
          last_reaction_actor_key: '15550177',
        });
        expect((kept.last_activity_at as Date).toISOString()).toBe(
          at(5).toISOString(),
        );

        await client.query(`DELETE FROM inbox_items WHERE id = $1`, [item.id]);
        await service.syncThread(workspaceId, key);
        const emptied = (await conv(client, workspaceId, key))!;
        expect(emptied).toMatchObject({
          last_reaction_at: null,
          last_reaction_emoji: null,
          last_reaction_from_me: null,
          last_reaction_actor_label: null,
          last_reaction_item_id: null,
          last_reaction_actor_key: null,
        });
        expect((emptied.last_activity_at as Date).toISOString()).toBe(
          T0.toISOString(),
        );
      }));

    it('a message stored after the reaction ends it, even when its platform clock reads earlier', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const base = {
          workspaceId,
          channelId: ch,
          platform: 'whatsapp',
          type: 'dm' as const,
          conversationId: '1010:15550177',
          authorPlatformId: '15550177',
          authorDisplayName: 'Maya',
        };
        const first = await seedItem(client, {
          ...base,
          text: 'hi',
          platformCreatedAt: T0,
        });
        await client.query(
          `UPDATE inbox_items SET created_at = $2 WHERE id = $1`,
          [first.id, at(1)],
        );
        const key = first.threadKey!;
        const { service } = build(db);
        await service.syncThread(workspaceId, key);
        await client.query(
          `UPDATE inbox_conversations
            SET last_reaction_at = $3, last_reaction_emoji = '😂',
                last_reaction_from_me = true, last_reaction_actor_label = NULL,
                last_reaction_item_id = $4, last_reaction_actor_key = 'me'
          WHERE workspace_id = $1 AND thread_key = $2`,
          [workspaceId, key, at(5), first.id],
        );

        // A resync with no new message keeps the reaction and its ordering.
        await service.syncThread(workspaceId, key);
        const kept = (await conv(client, workspaceId, key))!;
        expect(kept.last_reaction_emoji).toBe('😂');
        expect((kept.last_activity_at as Date).toISOString()).toBe(
          at(5).toISOString(),
        );

        // A late message: the platform says 10:03 (whole seconds, or a
        // retried webhook), but we stored it at 10:06, after the reaction.
        const late = await seedItem(client, {
          ...base,
          text: 'are you there?',
          platformCreatedAt: at(3),
        });
        await client.query(
          `UPDATE inbox_items SET created_at = $2 WHERE id = $1`,
          [late.id, at(6)],
        );
        await service.syncThread(workspaceId, key);
        const ended = (await conv(client, workspaceId, key))!;
        expect(ended).toMatchObject({
          last_snippet: 'are you there?',
          last_reaction_at: null,
          last_reaction_emoji: null,
          last_reaction_from_me: null,
          last_reaction_actor_label: null,
          last_reaction_item_id: null,
          last_reaction_actor_key: null,
        });
        expect((ended.last_activity_at as Date).toISOString()).toBe(
          at(3).toISOString(),
        );
      }));
  },
);
