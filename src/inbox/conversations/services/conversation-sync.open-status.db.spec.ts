import type { PoolClient } from 'pg';
import type { DbType } from '../../../drizzle/db';
import {
  describeInboxDb,
  seedChannel,
  seedItem,
  seedWorkspace,
  withInboxDb,
} from '../../testing/inbox-db';
import { ConversationSyncService } from './conversation-sync.service';

/** Done was removed (0111): every sync writes 'open' or 'later', never Done. */
const T0 = new Date('2026-12-18T10:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

function build(db: DbType): ConversationSyncService {
  const rt = {
    conversationChanged: jest.fn(),
    conversationRemoved: jest.fn(),
    countsChanged: jest.fn(),
    timelineAppended: jest.fn(),
  };
  return new ConversationSyncService(db, rt as never);
}

async function row(
  client: PoolClient,
  workspaceId: string,
  threadKey: string,
): Promise<{ status: string; done_at: Date | null; done_via: string | null }> {
  const r = await client.query<{
    status: string;
    done_at: Date | null;
    done_via: string | null;
  }>(
    `SELECT status, done_at, done_via FROM inbox_conversations
      WHERE workspace_id = $1 AND thread_key = $2`,
    [workspaceId, threadKey],
  );
  return r.rows[0];
}

async function inboundThread(client: PoolClient) {
  const { workspaceId, ownerId } = await seedWorkspace(client);
  const ch = await seedChannel(client, workspaceId, 'instagram');
  const inbound = await seedItem(client, {
    workspaceId,
    channelId: ch,
    platform: 'instagram',
    type: 'dm',
    conversationId: 'thr-open',
    text: 'hello',
    authorHandle: 'maya',
    platformCreatedAt: T0,
  });
  return { workspaceId, ownerId, ch, key: inbound.threadKey! };
}

describeInboxDb('ConversationSyncService after 0111', () => {
  it('a thread synced after 0111 is open', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, key } = await inboundThread(client);
      const res = await build(db).syncThread(workspaceId, key);
      expect(res.status).toBe('open');
      expect((await row(client, workspaceId, key)).status).toBe('open');
    }));

  it('a reply never changes the status', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId, ch, key } = await inboundThread(client);
      const service = build(db);
      await service.syncThread(workspaceId, key);
      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'instagram',
        type: 'dm',
        conversationId: 'thr-open',
        fromMe: true,
        authoredByUserId: ownerId,
        text: 'on it',
        platformCreatedAt: at(1),
      });
      const res = await service.syncThread(workspaceId, key, {
        kind: 'outbound',
        userId: ownerId,
        at: at(1),
      });
      expect(res.status).toBe('open');
      expect((await row(client, workspaceId, key)).status).toBe('open');
    }));

  it('a row an old process left as done is rewritten to open on its next sync', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, key } = await inboundThread(client);
      const service = build(db);
      await service.syncThread(workspaceId, key);
      await client.query(
        `UPDATE inbox_conversations SET status = 'done'
          WHERE workspace_id = $1 AND thread_key = $2`,
        [workspaceId, key],
      );
      await service.syncThread(workspaceId, key);
      expect((await row(client, workspaceId, key)).status).toBe('open');
    }));

  it('the done columns are never written', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, key } = await inboundThread(client);
      const service = build(db);
      await service.syncThread(workspaceId, key);
      const kept = at(-600);
      await client.query(
        `UPDATE inbox_conversations SET done_at = $3, done_via = 'manual'
          WHERE workspace_id = $1 AND thread_key = $2`,
        [workspaceId, key, kept],
      );
      await service.syncThread(workspaceId, key);
      const after = await row(client, workspaceId, key);
      expect(after.done_at?.getTime()).toBe(kept.getTime());
      expect(after.done_via).toBe('manual');
    }));
});
