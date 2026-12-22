// Reactions against a real, LOCAL Postgres (PLANNER_DB_TESTS=1, --runInBand).
// Every case runs in a transaction that is rolled back; the harness refuses
// non-local databases.
//
// The invariants (Phase D review focus 1): a removal clears that actor only,
// the exact id finds the row first and an alias only when it misses, a
// deleted row is never touched, and only a real change counts as one.

import type { PoolClient } from 'pg';
import {
  describeInboxDb,
  seedChannel,
  seedItem,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';
import { InboxReactionsService } from './inbox-reactions.service';

const T0 = new Date('2026-12-21T10:00:00.000Z');

async function metadataOf(
  client: PoolClient,
  id: string,
): Promise<Record<string, any> | null> {
  const r = await client.query<{ metadata: Record<string, any> | null }>(
    `SELECT metadata FROM inbox_items WHERE id = $1`,
    [id],
  );
  return r.rows[0].metadata;
}

async function world(client: PoolClient) {
  const { workspaceId } = await seedWorkspace(client);
  const channelId = await seedChannel(client, workspaceId, 'whatsapp');
  const other = await seedChannel(client, workspaceId, 'whatsapp');
  const base = {
    workspaceId,
    channelId,
    platform: 'whatsapp',
    type: 'dm' as const,
    conversationId: '1010:15550177',
    platformCreatedAt: T0,
  };
  const msg = await seedItem(client, {
    ...base,
    platformItemId: 'wamid.A',
    text: 'hi',
    metadata: { echo: true, platformAliases: ['wamid.A2', 'wamid.A3'] },
  });
  return { workspaceId, channelId, other, base, msg };
}

const rt = () => ({
  timelineAppended: jest.fn(),
  conversationChanged: jest.fn(),
  countsChanged: jest.fn(),
});

describeInboxDb('InboxReactionsService x Postgres', () => {
  it('sets, replaces and removes one actor without touching the others', () =>
    withInboxDb(async (db, client) => {
      const { channelId, msg } = await world(client);
      const svc = new InboxReactionsService(db, rt() as never);
      const apply = (actorKey: string, emoji: string | null) =>
        svc.applyReaction({
          channelId,
          targetPlatformItemId: 'wamid.A',
          actorKey,
          emoji,
        });

      expect(await apply('me', '👍')).toBe(true);
      expect(await apply('15550177', 'U+2764 U+FE0F')).toBe(true);
      expect((await metadataOf(client, msg.id))?.reactions).toEqual({
        me: '👍',
        '15550177': '❤️',
      });
      // Other keys survive.
      expect((await metadataOf(client, msg.id))?.echo).toBe(true);

      // Same again is not a change.
      expect(await apply('me', '👍')).toBe(false);
      expect(await apply('me', '😂')).toBe(true);

      expect(await apply('15550177', null)).toBe(true);
      expect((await metadataOf(client, msg.id))?.reactions).toEqual({
        me: '😂',
      });
      // Nothing left to remove for that actor.
      expect(await apply('15550177', null)).toBe(false);

      expect(await apply('me', null)).toBe(true);
      const after = await metadataOf(client, msg.id);
      expect(after).not.toHaveProperty('reactions');
      expect(after?.platformAliases).toEqual(['wamid.A2', 'wamid.A3']);
    }));

  it('finds the message by an alias, on its own channel only', () =>
    withInboxDb(async (db, client) => {
      const { channelId, other, msg } = await world(client);
      const svc = new InboxReactionsService(db, rt() as never);

      expect(
        await svc.applyReaction({
          channelId: other,
          targetPlatformItemId: 'wamid.A3',
          actorKey: 'me',
          emoji: '👍',
        }),
      ).toBe(false);
      expect(
        await svc.applyReaction({
          channelId,
          targetPlatformItemId: 'wamid.A3',
          actorKey: 'me',
          emoji: '👍',
        }),
      ).toBe(true);
      expect((await metadataOf(client, msg.id))?.reactions).toEqual({
        me: '👍',
      });
    }));

  it('an exact id wins over another row that lists it as an alias', () =>
    withInboxDb(async (db, client) => {
      const { channelId, base } = await world(client);
      const lister = await seedItem(client, {
        ...base,
        platformItemId: 'wamid.B',
        metadata: { platformAliases: ['wamid.C'] },
      });
      const exact = await seedItem(client, {
        ...base,
        platformItemId: 'wamid.C',
      });
      const svc = new InboxReactionsService(db, rt() as never);
      expect(
        await svc.applyReaction({
          channelId,
          targetPlatformItemId: 'wamid.C',
          actorKey: 'me',
          emoji: '👍',
        }),
      ).toBe(true);
      expect((await metadataOf(client, exact.id))?.reactions).toEqual({
        me: '👍',
      });
      expect(await metadataOf(client, lister.id)).toEqual({
        platformAliases: ['wamid.C'],
      });
    }));

  it('a message we never stored is a miss and changes nothing', () =>
    withInboxDb(async (db, client) => {
      const { channelId, msg } = await world(client);
      const svc = new InboxReactionsService(db, rt() as never);
      expect(
        await svc.applyReaction({
          channelId,
          targetPlatformItemId: 'wamid.NOPE',
          actorKey: 'me',
          emoji: '👍',
        }),
      ).toBe(false);
      expect(await metadataOf(client, msg.id)).toEqual({
        echo: true,
        platformAliases: ['wamid.A2', 'wamid.A3'],
      });
    }));

  it('an unreadable onlyIfCurrent never clears the stored reaction', () =>
    withInboxDb(async (db, client) => {
      const { channelId, msg } = await world(client);
      const svc = new InboxReactionsService(db, rt() as never);
      const input = {
        channelId,
        targetPlatformItemId: 'wamid.A',
        actorKey: 'u1',
      };
      await svc.applyReaction({ ...input, emoji: '❤️' });
      expect(
        await svc.applyReaction({
          ...input,
          emoji: null,
          onlyIfCurrent: '<:party:1>',
        }),
      ).toBe(false);
      expect((await metadataOf(client, msg.id))?.reactions).toEqual({
        u1: '❤️',
      });
    }));

  it('never touches a deleted message', () =>
    withInboxDb(async (db, client) => {
      const { channelId, base } = await world(client);
      const gone = await seedItem(client, {
        ...base,
        platformItemId: 'wamid.GONE',
        text: '[deleted]',
        metadata: { deletedAt: T0.toISOString() },
      });
      const svc = new InboxReactionsService(db, rt() as never);
      expect(
        await svc.applyReaction({
          channelId,
          targetPlatformItemId: 'wamid.GONE',
          actorKey: 'me',
          emoji: '👍',
        }),
      ).toBe(false);
      expect(await metadataOf(client, gone.id)).toEqual({
        deletedAt: T0.toISOString(),
      });
    }));

  it('a conditional removal leaves a newer emoji alone', () =>
    withInboxDb(async (db, client) => {
      const { channelId, msg } = await world(client);
      const svc = new InboxReactionsService(db, rt() as never);
      const input = {
        channelId,
        targetPlatformItemId: 'wamid.A',
        actorKey: 'u1',
      };
      await svc.applyReaction({ ...input, emoji: '❤️' });
      expect(
        await svc.applyReaction({ ...input, emoji: null, onlyIfCurrent: '👍' }),
      ).toBe(false);
      expect((await metadataOf(client, msg.id))?.reactions).toEqual({
        u1: '❤️',
      });
      expect(
        await svc.applyReaction({ ...input, emoji: null, onlyIfCurrent: '❤️' }),
      ).toBe(true);
    }));

  it('scopes to the conversation when one is given (Telegram ids repeat per chat)', () =>
    withInboxDb(async (db, client) => {
      const { channelId, msg } = await world(client);
      const svc = new InboxReactionsService(db, rt() as never);
      const input = {
        channelId,
        targetPlatformItemId: 'wamid.A',
        actorKey: 'u1',
        emoji: '👍',
      };
      expect(
        await svc.applyReaction({ ...input, conversationId: 'another-chat' }),
      ).toBe(false);
      expect(
        await svc.applyReaction({ ...input, conversationId: '1010:15550177' }),
      ).toBe(true);
      expect((await metadataOf(client, msg.id))?.reactions).toEqual({
        u1: '👍',
      });
    }));

  it('a stored non-object reactions value is replaced, not crashed on', () =>
    withInboxDb(async (db, client) => {
      const { channelId, base } = await world(client);
      const odd = await seedItem(client, {
        ...base,
        platformItemId: 'wamid.ODD',
        metadata: { reactions: ['junk'] },
      });
      const svc = new InboxReactionsService(db, rt() as never);
      expect(
        await svc.applyReaction({
          channelId,
          targetPlatformItemId: 'wamid.ODD',
          actorKey: 'me',
          emoji: '👍',
        }),
      ).toBe(true);
      expect((await metadataOf(client, odd.id))?.reactions).toEqual({
        me: '👍',
      });
    }));

  it('emits an entry-less refresh for the conversation of the row', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, channelId, msg } = await world(client);
      const conv = await client.query<{ id: string }>(
        `INSERT INTO inbox_conversations
           (workspace_id, channel_id, kind, thread_key, platform, status, last_message_at)
         VALUES ($1, $2, 'dm', $3, 'whatsapp', 'open', now()) RETURNING id`,
        [workspaceId, channelId, msg.threadKey],
      );
      const realtime = rt();
      const svc = new InboxReactionsService(db, realtime as never);
      await svc.applyReaction({
        channelId,
        targetPlatformItemId: 'wamid.A2',
        actorKey: 'me',
        emoji: '👍',
      });
      expect(realtime.timelineAppended).toHaveBeenCalledWith(
        workspaceId,
        conv.rows[0].id,
        null,
        null,
      );

      realtime.timelineAppended.mockClear();
      await svc.notifyChanged(channelId, 'wamid.A');
      expect(realtime.timelineAppended).toHaveBeenCalledTimes(1);
    }));
});
