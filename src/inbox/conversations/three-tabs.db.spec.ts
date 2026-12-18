import type { PoolClient } from 'pg';
import type { DbType } from '../../drizzle/db';
import { WorkspaceRoleService } from '../../workspace-members/workspace-role.service';
import {
  describeInboxDb,
  seedChannel,
  seedItem,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';
import type { ListConversationsQueryDto } from './dto/list-conversations.query';
import { ConversationListService } from './services/conversation-list.service';
import { ConversationMutationsService } from './services/conversation-mutations.service';
import { ConversationPresenter } from './services/conversation-presenter.service';
import { ConversationSyncService } from './services/conversation-sync.service';
import type { InboxNotifyService } from './services/inbox-notify.service';
import type { InboxRealtimeService } from './services/inbox-realtime.service';
import type { LaterWakeService } from './services/later-wake.service';

/** Part 3: the tabs All | Later | Scheduled and their counts (0111). */
const T0 = new Date('2026-12-18T10:00:00.000Z');
const NOW = new Date('2026-12-18T12:00:00.000Z');
let seq = 0;

interface Over {
  status?: string;
  unread?: number;
  archived?: boolean;
}

/** A raw row; a legacy status is inserted as an old process would. */
async function seedConv(
  client: PoolClient,
  workspaceId: string,
  channelId: number,
  o: Over = {},
): Promise<string> {
  seq += 1;
  const r = await client.query<{ id: string }>(
    `INSERT INTO inbox_conversations
       (workspace_id, channel_id, platform, kind, thread_key, status,
        unread_count, last_message_at, last_snippet, archived_at,
        later_until_reply)
     VALUES ($1,$2,'facebook','dm',$3,$4,$5,$6,'hello',$7,$8)
     RETURNING id`,
    [
      workspaceId,
      channelId,
      `${channelId}:tabs${seq}`,
      o.status ?? 'open',
      o.unread ?? 0,
      new Date(T0.getTime() + seq * 1000),
      o.archived ? '2026-12-01T00:00:00Z' : null,
      o.status === 'later',
    ],
  );
  return r.rows[0].id;
}

const q = (o: Partial<ListConversationsQueryDto> = {}) =>
  ({ view: 'all', ...o }) as ListConversationsQueryDto;

function fake<T>(impl: object): jest.Mocked<T> {
  return impl as unknown as jest.Mocked<T>;
}

function mutations(db: DbType) {
  const realtime = fake<InboxRealtimeService>({
    conversationChanged: jest.fn(),
    conversationRemoved: jest.fn(),
    countsChanged: jest.fn(),
    timelineAppended: jest.fn(),
  });
  return new ConversationMutationsService(
    db,
    new ConversationSyncService(db, realtime),
    new ConversationPresenter(db),
    new WorkspaceRoleService(db),
    fake<InboxNotifyService>({ assigned: jest.fn() }),
    fake<LaterWakeService>({
      schedule: jest.fn().mockResolvedValue(undefined),
    }),
    realtime,
  );
}

/** A real DM thread whose conversation row the sync created. */
async function syncedConversation(
  client: PoolClient,
  db: DbType,
  workspaceId: string,
  channelId: number,
): Promise<string> {
  seq += 1;
  const item = await seedItem(client, {
    workspaceId,
    channelId,
    platform: 'instagram',
    type: 'dm',
    conversationId: `tabs-dm-${seq}`,
    text: 'hello',
    authorHandle: 'maya',
    platformCreatedAt: T0,
  });
  const res = await new ConversationSyncService(
    db,
    fake<InboxRealtimeService>({
      conversationChanged: jest.fn(),
      conversationRemoved: jest.fn(),
      countsChanged: jest.fn(),
      timelineAppended: jest.fn(),
    }),
  ).syncThread(workspaceId, item.threadKey!);
  return res.conversationId!;
}

describeInboxDb('Inbox tabs All | Later | Scheduled', () => {
  it('All lists open and leaves out later and archived', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'facebook');
      const open = await seedConv(client, workspaceId, ch);
      await seedConv(client, workspaceId, ch, { status: 'later' });
      await seedConv(client, workspaceId, ch, { archived: true });
      const svc = new ConversationListService(
        db,
        new ConversationPresenter(db),
      );
      const res = await svc.list(workspaceId, ownerId, q(), NOW);
      expect(res.rows.map((r) => r.id)).toEqual([open]);
      expect(res.rows[0].status).toBe('open');
    }));

  it('a legacy done row is listed in All as open', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'facebook');
      const legacy = await seedConv(client, workspaceId, ch, {
        status: 'done',
      });
      const svc = new ConversationListService(
        db,
        new ConversationPresenter(db),
      );
      const res = await svc.list(workspaceId, ownerId, q(), NOW);
      expect(res.rows.map((r) => r.id)).toEqual([legacy]);
      expect(res.rows[0]).toMatchObject({
        status: 'open',
        doneBy: null,
        doneAt: null,
        doneVia: null,
      });
    }));

  it('Later lists only later', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'facebook');
      await seedConv(client, workspaceId, ch);
      const later = await seedConv(client, workspaceId, ch, {
        status: 'later',
      });
      const svc = new ConversationListService(
        db,
        new ConversationPresenter(db),
      );
      const res = await svc.list(
        workspaceId,
        ownerId,
        q({ view: 'later' }),
        NOW,
      );
      expect(res.rows.map((r) => r.id)).toEqual([later]);
    }));

  it('counts all, unread and later; a snoozed or archived unread is left out', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'facebook');
      await seedConv(client, workspaceId, ch, { unread: 2 });
      await seedConv(client, workspaceId, ch);
      await seedConv(client, workspaceId, ch, { status: 'later', unread: 1 });
      await seedConv(client, workspaceId, ch, { status: 'done', unread: 1 });
      await seedConv(client, workspaceId, ch, { archived: true, unread: 3 });
      const counts = await new ConversationPresenter(db).counts(
        workspaceId,
        NOW,
      );
      expect(counts).toMatchObject({
        all: 3,
        unread: 2,
        later: 1,
        scheduled: 0,
        toReply: 2,
      });
    }));

  it('bulk open moves Later back to All, and bulk done does the same', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const a = await syncedConversation(client, db, workspaceId, ch);
      const b = await syncedConversation(client, db, workspaceId, ch);
      const svc = mutations(db);
      for (const id of [a, b]) {
        await svc.patch(
          workspaceId,
          id,
          ownerId,
          { status: 'later', laterUntilReply: true },
          NOW,
        );
      }
      const open = await svc.bulk(
        workspaceId,
        ownerId,
        { ids: [a], action: 'open' },
        NOW,
      );
      const done = await svc.bulk(
        workspaceId,
        ownerId,
        { ids: [b], action: 'done' },
        NOW,
      );
      expect(open.rows[0].status).toBe('open');
      expect(done.rows[0].status).toBe('open');
    }));

  it('undo of Later restores open, never a legacy status', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      const id = await syncedConversation(client, db, workspaceId, ch);
      // An old process left it as to_reply.
      await client.query(
        `UPDATE inbox_conversations SET status = 'to_reply' WHERE id = $1`,
        [id],
      );
      const res = await mutations(db).patch(
        workspaceId,
        id,
        ownerId,
        { status: 'later', laterUntilReply: true },
        NOW,
      );
      expect(res.row.status).toBe('later');
      expect(res.undo).toEqual({ status: 'open' });
    }));
});
