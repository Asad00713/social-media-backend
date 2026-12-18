// InboxService.renameDmParticipant against a real, LOCAL Postgres
// (PLANNER_DB_TESTS=1, --runInBand), rolled back after each case.
//
// The invariant: a contact's saved name lands on the customer's INBOUND
// messages of the named conversations of ONE channel, and on nothing else
// (not our replies, not another conversation, not another channel).

// InboxService writes through the module-level `db`; point it at the rollback
// harness connection for each test.
const mockHolder: { db: any } = { db: null };
jest.mock('../drizzle/db', () => ({
  db: new Proxy(
    {},
    {
      get: (_t, prop) => mockHolder.db[prop as string],
    },
  ),
}));

import type { PoolClient } from 'pg';
import type { DbType } from '../drizzle/db';
import { ConversationSyncService } from './conversations/services/conversation-sync.service';
import { InboxService } from './inbox.service';
import {
  describeInboxDb,
  seedChannel,
  seedItem,
  seedWorkspace,
  withInboxDb,
} from './testing/inbox-db';

const T0 = new Date('2026-12-17T10:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

function buildService(db: DbType) {
  mockHolder.db = db;
  const rt = {
    conversationChanged: jest.fn(),
    conversationRemoved: jest.fn(),
    countsChanged: jest.fn(),
    timelineAppended: jest.fn(),
  };
  const sync = new ConversationSyncService(db, rt as never);
  const resync = { enqueue: jest.fn(), syncOrEnqueue: jest.fn() };
  const service = new InboxService(
    { emit: jest.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    rt as never,
    sync,
    resync as never,
    { get: jest.fn() } as never,
    { newInbound: jest.fn() } as never,
    {} as never,
  );
  return { service, resync };
}

async function nameOf(client: PoolClient, id: string) {
  const r = await client.query<{ author_display_name: string | null }>(
    'SELECT author_display_name FROM inbox_items WHERE id = $1',
    [id],
  );
  return r.rows[0].author_display_name;
}

describeInboxDb('InboxService.renameDmParticipant (database)', () => {
  it('renames the inbound rows of the named conversations only, then resyncs them', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const otherChannel = await seedChannel(client, workspaceId, 'whatsapp');
      const base = {
        workspaceId,
        channelId,
        platform: 'whatsapp',
        type: 'dm' as const,
      };

      const phoneIn = await seedItem(client, {
        ...base,
        conversationId: '106:16505551234',
        fromMe: false,
        authorDisplayName: '+16505551234',
        platformCreatedAt: at(1),
      });
      const phoneOut = await seedItem(client, {
        ...base,
        conversationId: '106:16505551234',
        fromMe: true,
        authorDisplayName: 'Our Shop',
        platformCreatedAt: at(2),
      });
      const bsuidIn = await seedItem(client, {
        ...base,
        conversationId: '106:US.1',
        fromMe: false,
        authorDisplayName: 'Profile Name',
        platformCreatedAt: at(3),
      });
      const strangerIn = await seedItem(client, {
        ...base,
        conversationId: '106:4915112345678',
        fromMe: false,
        authorDisplayName: 'Someone Else',
        platformCreatedAt: at(4),
      });
      const otherChannelIn = await seedItem(client, {
        workspaceId,
        channelId: otherChannel,
        platform: 'whatsapp',
        type: 'dm',
        conversationId: '106:16505551234',
        fromMe: false,
        authorDisplayName: '+16505551234',
        platformCreatedAt: at(5),
      });

      const { service, resync } = buildService(db);
      const changed = await service.renameDmParticipant({
        workspaceId,
        channelId,
        conversationIds: ['106:16505551234', '106:US.1'],
        name: 'Pablo Morales',
      });

      expect(changed).toBe(2);
      expect(await nameOf(client, phoneIn.id)).toBe('Pablo Morales');
      expect(await nameOf(client, bsuidIn.id)).toBe('Pablo Morales');
      expect(await nameOf(client, phoneOut.id)).toBe('Our Shop');
      expect(await nameOf(client, strangerIn.id)).toBe('Someone Else');
      expect(await nameOf(client, otherChannelIn.id)).toBe('+16505551234');

      expect(resync.syncOrEnqueue).toHaveBeenCalledTimes(1);
      const [ws, keys] = resync.syncOrEnqueue.mock.calls[0];
      expect(ws).toBe(workspaceId);
      expect([...keys].sort()).toEqual(
        [`${channelId}:106:16505551234`, `${channelId}:106:US.1`].sort(),
      );
    }));

  it('a row that already holds the name is not rewritten and nothing is resynced', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      await seedItem(client, {
        workspaceId,
        channelId,
        platform: 'whatsapp',
        type: 'dm',
        conversationId: '106:16505551234',
        fromMe: false,
        authorDisplayName: 'Pablo Morales',
        platformCreatedAt: at(1),
      });

      const { service, resync } = buildService(db);
      const changed = await service.renameDmParticipant({
        workspaceId,
        channelId,
        conversationIds: ['106:16505551234'],
        name: 'Pablo Morales',
      });

      expect(changed).toBe(0);
      expect(resync.syncOrEnqueue).not.toHaveBeenCalled();
    }));

  it('no conversation ids is a no-op', () =>
    withInboxDb(async (db) => {
      const { service, resync } = buildService(db);
      expect(
        await service.renameDmParticipant({
          workspaceId: '00000000-0000-0000-0000-000000000000',
          channelId: 1,
          conversationIds: [],
          name: 'X',
        }),
      ).toBe(0);
      expect(resync.syncOrEnqueue).not.toHaveBeenCalled();
    }));
});
