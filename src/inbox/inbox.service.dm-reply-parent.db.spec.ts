// A webhook echo of our own reply can land before the send writes its row.
// The echo knows no parent; the send's upsert must still leave the row with
// it, and a later upsert without a parent must never clear it (real Postgres).
const mockHolder: { db: Record<string, unknown> } = { db: {} };
jest.mock('../drizzle/db', () => ({
  db: new Proxy(
    {},
    {
      get: (_t, prop) => mockHolder.db[prop as string],
    },
  ),
}));

import { and, eq, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DbType } from '../drizzle/db';
import { inboxItems } from '../drizzle/schema/inbox.schema';
import {
  describeInboxDb,
  seedChannel,
  seedWorkspace,
  withInboxDb,
} from './testing/inbox-db';
import { InboxService } from './inbox.service';
import { ConversationSyncService } from './conversations/services/conversation-sync.service';

function buildInbox(db: DbType) {
  mockHolder.db = db as unknown as Record<string, unknown>;
  const rt = {
    conversationChanged: jest.fn(),
    conversationRemoved: jest.fn(),
    countsChanged: jest.fn(),
    timelineAppended: jest.fn(),
  };
  const sync = new ConversationSyncService(db, rt as never);
  return new InboxService(
    { emit: jest.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    rt as never,
    sync,
    { enqueue: jest.fn(), syncOrEnqueue: jest.fn() } as never,
    { get: jest.fn() } as never,
    { newInbound: jest.fn() } as never,
    {} as never, // SendLockService: unused on this path
  );
}

const AT = new Date('2026-12-21T10:00:00.000Z');

describeInboxDb('upsertDm keeps the reply parent (real Postgres)', () => {
  it('an echo first, then the send: the row has the parent; a bare re-upsert keeps it', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const inbox = buildInbox(db);
      const base = {
        workspaceId,
        channelId,
        platform: 'whatsapp' as const,
        conversationId: '1010:155',
        platformItemId: 'wamid.MINE',
        text: 'on it',
        fromMe: true,
        platformCreatedAt: AT,
      };

      await inbox.upsertDm(base); // the echo
      await inbox.upsertDm({ ...base, platformParentId: 'wamid.PARENT' }); // the send
      await inbox.upsertDm(base); // a late redelivery of the echo

      const row = await db.query.inboxItems.findFirst({
        where: and(
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.platformItemId, 'wamid.MINE'),
        ),
      });
      expect(row?.platformParentId).toBe('wamid.PARENT');
    }));
});

// Runs without a database: the ON CONFLICT set clause itself, as SQL.
describe('upsertDm ON CONFLICT set clause', () => {
  it('takes the incoming parent when it has one, else keeps the stored one', async () => {
    let set: Record<string, unknown> = {};
    const chain = (result: unknown): unknown =>
      new Proxy(
        {},
        {
          get: (_t, prop: string) =>
            prop === 'then'
              ? (res: (v: unknown) => unknown) => res(result)
              : (...args: unknown[]) => {
                  if (prop === 'onConflictDoUpdate') {
                    set = (args[0] as { set: Record<string, unknown> }).set;
                  }
                  return chain(result);
                },
        },
      );
    const fake = { select: () => chain([]), insert: () => chain([]) };
    const inbox = buildInbox(fake as unknown as DbType);

    await inbox.upsertDm({
      workspaceId: 'ws',
      channelId: 7,
      platform: 'whatsapp',
      conversationId: '1010:155',
      platformItemId: 'wamid.MINE',
      platformParentId: 'wamid.PARENT',
      text: 'on it',
      fromMe: true,
      platformCreatedAt: AT,
    });

    expect(set.platformParentId).toBeDefined();
    const q = new PgDialect().sqlToQuery(set.platformParentId as SQL);
    expect(q.sql).toBe(
      'COALESCE(EXCLUDED.platform_parent_id, "inbox_items"."platform_parent_id")',
    );
  });
});

describeInboxDb('a reply we chose keeps its mark (real Postgres)', () => {
  it('replyChosen survives an echo before and after the send', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'mastodon');
      const inbox = buildInbox(db);
      const base = {
        workspaceId,
        channelId,
        platform: 'mastodon' as const,
        conversationId: 'ctx-1',
        platformItemId: 'status-MINE',
        text: 'on it',
        fromMe: true,
        platformCreatedAt: AT,
      };

      await inbox.upsertDm({ ...base, metadata: { echo: true } });
      await inbox.upsertDm({
        ...base,
        platformParentId: 'status-PARENT',
        metadata: { replyChosen: true },
      });
      await inbox.upsertDm({ ...base, metadata: { echo: true } });

      const row = await db.query.inboxItems.findFirst({
        where: and(
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.platformItemId, 'status-MINE'),
        ),
      });
      expect(row?.platformParentId).toBe('status-PARENT');
      expect(row?.metadata).toMatchObject({ replyChosen: true, echo: true });
    }));

  it('importDms stores the parent of an imported reply', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const inbox = buildInbox(db);
      const common = {
        conversationId: '1010:155',
        fromMe: false,
        authorPlatformId: '155',
        authorHandle: '+155',
        authorDisplayName: 'Ana',
        platformCreatedAt: AT,
      };
      await inbox.importDms(workspaceId, channelId, [
        { ...common, platformItemId: 'wamid.Q', text: 'which one?' },
        {
          ...common,
          platformItemId: 'wamid.A',
          text: 'this one',
          platformParentId: 'wamid.Q',
        },
      ]);
      const rows = await db.query.inboxItems.findMany({
        where: eq(inboxItems.channelId, channelId),
        columns: { platformItemId: true, platformParentId: true },
      });
      expect(
        Object.fromEntries(
          rows.map((r) => [r.platformItemId, r.platformParentId]),
        ),
      ).toEqual({ 'wamid.Q': null, 'wamid.A': 'wamid.Q' });
    }));
});

// Runs without a database: the rows importDms hands to the insert.
describe('importDms values', () => {
  it('carries an imported reply parent, null when there is none', async () => {
    let values: Array<Record<string, unknown>> = [];
    const chain = (result: unknown): unknown =>
      new Proxy(
        {},
        {
          get: (_t, prop: string) =>
            prop === 'then'
              ? (res: (v: unknown) => unknown) => res(result)
              : (...args: unknown[]) => {
                  if (prop === 'values') {
                    values = args[0] as Array<Record<string, unknown>>;
                  }
                  return chain(result);
                },
        },
      );
    const fake = { insert: () => chain([]) };
    const inbox = buildInbox(fake as unknown as DbType);
    const common = {
      conversationId: '1010:155',
      fromMe: false,
      authorPlatformId: '155',
      authorHandle: '+155',
      authorDisplayName: 'Ana',
      text: 'x',
      platformCreatedAt: AT,
    };
    await inbox.importDms('ws', 7, [
      { ...common, platformItemId: 'wamid.Q' },
      { ...common, platformItemId: 'wamid.A', platformParentId: 'wamid.Q' },
    ]);
    expect(values.map((v) => v.platformParentId)).toEqual([null, 'wamid.Q']);
  });
});
