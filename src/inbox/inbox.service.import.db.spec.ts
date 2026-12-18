// InboxService writes through the module-level `db`. Point that at the
// rollback harness connection for the duration of each test.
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
import {
  describeInboxDb,
  seedChannel,
  seedWorkspace,
  withInboxDb,
} from './testing/inbox-db';
import { InboxService, type ImportedDmRow } from './inbox.service';
import { ConversationSyncService } from './conversations/services/conversation-sync.service';

const T0 = new Date('2026-10-26T10:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const CONV = '5550001:9990001';

function build(db: DbType) {
  mockHolder.db = db;
  const rt = {
    conversationChanged: jest.fn(),
    conversationRemoved: jest.fn(),
    countsChanged: jest.fn(),
    timelineAppended: jest.fn(),
  };
  const sync = new ConversationSyncService(db, rt as never);
  const resync = {
    enqueue: jest.fn(),
    syncOrEnqueue: jest.fn((ws: string, keys: string[]) =>
      sync.syncThreads(ws, [...keys]),
    ),
  };
  const emitter = { emit: jest.fn() };
  const notify = { newInbound: jest.fn() };
  const service = new InboxService(
    emitter as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    rt as never,
    sync,
    resync as never,
    { get: jest.fn() } as never,
    notify as never,
    {} as never, // SendLockService: unused on this path
  );
  return { service, sync, resync, rt, emitter, notify };
}

const row = (over: Partial<ImportedDmRow> = {}): ImportedDmRow => ({
  conversationId: CONV,
  platformItemId: `wamid.${Math.random().toString(36).slice(2)}`,
  fromMe: false,
  authorPlatformId: '9990001',
  authorHandle: '9990001',
  authorDisplayName: 'Ana',
  text: 'hello',
  platformCreatedAt: at(1),
  ...over,
});

interface StoredRow {
  status: string;
  from_me: boolean;
  text: string | null;
  metadata: Record<string, any>;
}

async function stored(
  client: PoolClient,
  channelId: number,
  platformItemId: string,
): Promise<StoredRow | undefined> {
  const r = await client.query<StoredRow>(
    `SELECT status, from_me, text, metadata FROM inbox_items
      WHERE channel_id = $1 AND platform_item_id = $2`,
    [channelId, platformItemId],
  );
  return r.rows[0];
}

async function countRows(client: PoolClient, channelId: number) {
  const r = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM inbox_items WHERE channel_id = $1`,
    [channelId],
  );
  return Number(r.rows[0].n);
}

describeInboxDb('InboxService import / attach / edit primitives', () => {
  it('imports history quietly: items stored done/replied, flagged imported, no notify, no emit, no unread', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      const { service, resync, rt, emitter, notify } = build(db);

      const inbound = row({ platformItemId: 'wamid.in' });
      const outbound = row({
        platformItemId: 'wamid.out',
        fromMe: true,
        text: 'we replied',
        platformCreatedAt: at(2),
      });
      const placeholder = row({
        platformItemId: 'wamid.media',
        text: '',
        platformCreatedAt: at(3),
        metadata: { mediaPlaceholder: { kind: 'image' } },
      });

      const out = await service.importDms(workspaceId, ch, [
        inbound,
        outbound,
        placeholder,
      ]);

      expect(out.inserted).toBe(3);
      expect(out.threadKeys).toEqual([`${ch}:${CONV}`]);
      expect(resync.syncOrEnqueue).toHaveBeenCalledTimes(1);

      const a = await stored(client, ch, 'wamid.in');
      expect(a).toMatchObject({ status: 'done', from_me: false });
      expect(a?.metadata.imported).toBe(true);
      const b = await stored(client, ch, 'wamid.out');
      expect(b).toMatchObject({ status: 'replied', from_me: true });
      expect(b?.metadata.imported).toBe(true);
      const c = await stored(client, ch, 'wamid.media');
      expect(c?.metadata.imported).toBe(true);
      expect(c?.metadata.mediaPlaceholder).toEqual({ kind: 'image' });

      expect(notify.newInbound).not.toHaveBeenCalled();
      expect(rt.timelineAppended).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();

      const conv = await client.query<{
        status: string;
        unread_count: number;
        last_inbound_at: Date | null;
        reply_window_closes_at: Date | null;
      }>(
        `SELECT status, unread_count, last_inbound_at, reply_window_closes_at
           FROM inbox_conversations WHERE workspace_id = $1 AND thread_key = $2`,
        [workspaceId, `${ch}:${CONV}`],
      );
      expect(conv.rows).toHaveLength(1);
      // Imported history lands in All, never Later, and with nothing to read.
      expect(conv.rows[0].status).toBe('open');
      expect(conv.rows[0].unread_count).toBe(0);
      expect(conv.rows[0].last_inbound_at).toBeNull();
      expect(conv.rows[0].reply_window_closes_at).toBeNull();
    }));

  it('writes only open | later conversation statuses (the 0112 CHECK) and keeps Later', () =>
    withInboxDb(async (db, client) => {
      // 0112 narrows the check to ('open', 'later'). NOT VALID: older scratch
      // rows are not re-checked, every write from here on is.
      await client.query(
        `ALTER TABLE inbox_conversations DROP CONSTRAINT IF EXISTS inbox_conversations_status_chk`,
      );
      await client.query(
        `ALTER TABLE inbox_conversations ADD CONSTRAINT inbox_conversations_status_chk
           CHECK (status IN ('open', 'later')) NOT VALID`,
      );
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      const { service, sync } = build(db);
      const key = `${ch}:${CONV}`;
      const status = async () =>
        (
          await client.query<{ status: string; later_until_reply: boolean }>(
            `SELECT status, later_until_reply FROM inbox_conversations
              WHERE workspace_id = $1 AND thread_key = $2`,
            [workspaceId, key],
          )
        ).rows[0];

      await service.importDms(workspaceId, ch, [
        row({ platformItemId: 'wamid.a', platformCreatedAt: at(1) }),
        row({
          platformItemId: 'wamid.b',
          fromMe: true,
          platformCreatedAt: at(2),
        }),
      ]);
      expect(await status()).toMatchObject({ status: 'open' });

      await sync.syncThread(workspaceId, key, {
        kind: 'manual',
        userId: ownerId,
        status: 'later',
        laterUntilReply: true,
      });
      // More history, inbound and dated after everything stored: still Later.
      await service.importDms(workspaceId, ch, [
        row({ platformItemId: 'wamid.c', platformCreatedAt: at(90) }),
        row({
          platformItemId: 'wamid.d',
          text: '',
          platformCreatedAt: at(91),
          metadata: { mediaPlaceholder: { kind: 'image' } },
        }),
      ]);
      await service.attachImportedMedia({
        workspaceId,
        channelId: ch,
        platformItemId: 'wamid.d',
        attachment: { kind: 'image', url: 'https://r2.example/d.jpg' },
        kind: 'image',
      });
      await service.editDmByPlatformItemId({
        workspaceId,
        channelId: ch,
        platformItemId: 'wamid.c',
        text: 'edited',
        editedAt: at(95),
      });
      expect(await status()).toEqual({
        status: 'later',
        later_until_reply: true,
      });
    }));

  it('a history row never overwrites a live row with the same id', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      const { service, resync } = build(db);

      const delivery = { state: 'read', at: '2026-12-16T10:05:00.000Z' };
      await service.upsertDm({
        workspaceId,
        channelId: ch,
        platform: 'whatsapp',
        conversationId: CONV,
        platformItemId: 'wamid.X',
        text: 'live reply',
        fromMe: true,
        platformCreatedAt: at(1),
        metadata: { delivery },
      });
      resync.syncOrEnqueue.mockClear();

      const out = await service.importDms(workspaceId, ch, [
        row({ platformItemId: 'wamid.X', fromMe: false, text: 'from history' }),
      ]);

      expect(out).toEqual({ inserted: 0, threadKeys: [] });
      expect(resync.syncOrEnqueue).not.toHaveBeenCalled();
      const live = await stored(client, ch, 'wamid.X');
      expect(live).toMatchObject({ from_me: true, text: 'live reply' });
      expect('imported' in (live?.metadata ?? {})).toBe(false);
      expect(live?.metadata.delivery).toEqual(delivery);
      expect(await countRows(client, ch)).toBe(1);
    }));

  it('importing the same batch twice inserts nothing and syncs nothing the second time', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      const { service, resync } = build(db);
      const batch = [row(), row(), row({ fromMe: true })];

      expect((await service.importDms(workspaceId, ch, batch)).inserted).toBe(
        3,
      );
      resync.syncOrEnqueue.mockClear();

      const again = await service.importDms(workspaceId, ch, batch);
      expect(again).toEqual({ inserted: 0, threadKeys: [] });
      expect(resync.syncOrEnqueue).not.toHaveBeenCalled();
      expect(await countRows(client, ch)).toBe(3);
    }));

  it('imports 1,200 rows in three batches with one resync call', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      const { service, resync } = build(db);
      const insertSpy = jest.spyOn(db, 'insert');

      const rows = Array.from({ length: 1200 }, (_, n) =>
        row({
          platformItemId: `wamid.bulk-${n}`,
          fromMe: n % 2 === 0,
          platformCreatedAt: at(n),
        }),
      );
      const out = await service.importDms(workspaceId, ch, rows);

      expect(out.inserted).toBe(1200);
      expect(out.threadKeys).toEqual([`${ch}:${CONV}`]);
      expect(insertSpy).toHaveBeenCalledTimes(3);
      expect(await countRows(client, ch)).toBe(1200);
      expect(resync.syncOrEnqueue).toHaveBeenCalledTimes(1);
    }));

  describe('attachImportedMedia', () => {
    it('attaches media to an imported placeholder: url set, placeholder gone, caption fills an empty text', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const { service, emitter, notify } = build(db);
        await service.importDms(workspaceId, ch, [
          row({
            platformItemId: 'wamid.media',
            text: '',
            metadata: { mediaPlaceholder: { kind: 'image' } },
          }),
        ]);
        emitter.emit.mockClear();

        const ok = await service.attachImportedMedia({
          workspaceId,
          channelId: ch,
          platformItemId: 'wamid.media',
          attachment: {
            kind: 'image',
            url: 'https://cdn.example/a.jpg',
            contentType: 'image/jpeg',
          },
          kind: 'image',
          caption: 'look at this',
        });

        expect(ok).toBe(true);
        const r = await stored(client, ch, 'wamid.media');
        const attachments = r?.metadata.attachments as { url: string }[];
        expect(attachments[0].url).toBe('https://cdn.example/a.jpg');
        expect('mediaPlaceholder' in (r?.metadata ?? {})).toBe(false);
        expect(r?.metadata.imported).toBe(true);
        expect(r?.text).toBe('look at this');
        expect(emitter.emit).toHaveBeenCalledWith(
          workspaceId,
          'inbox.item.updated',
          expect.objectContaining({ channelId: ch }),
        );
        expect(emitter.emit).not.toHaveBeenCalledWith(
          workspaceId,
          'inbox.item.created',
          expect.anything(),
        );
        expect(notify.newInbound).not.toHaveBeenCalled();
      }));

    it('never overwrites a text that is already there', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const { service } = build(db);
        await service.importDms(workspaceId, ch, [
          row({ platformItemId: 'wamid.m', text: 'original' }),
        ]);

        await service.attachImportedMedia({
          workspaceId,
          channelId: ch,
          platformItemId: 'wamid.m',
          attachment: { kind: 'file', url: 'https://cdn.example/d.pdf' },
          kind: 'file',
          caption: 'other',
        });
        expect((await stored(client, ch, 'wamid.m'))?.text).toBe('original');
      }));

    it('returns false and leaves a live row untouched', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const { service, resync } = build(db);
        await service.upsertDm({
          workspaceId,
          channelId: ch,
          platform: 'whatsapp',
          conversationId: CONV,
          platformItemId: 'wamid.X',
          text: 'live',
          fromMe: true,
          platformCreatedAt: at(1),
          metadata: { delivery: { state: 'sent', at: '2026-12-16T10:00:00Z' } },
        });
        const before = await stored(client, ch, 'wamid.X');
        resync.syncOrEnqueue.mockClear();

        const ok = await service.attachImportedMedia({
          workspaceId,
          channelId: ch,
          platformItemId: 'wamid.X',
          attachment: { kind: 'image', url: 'https://cdn.example/a.jpg' },
          kind: 'image',
        });

        expect(ok).toBe(false);
        expect(await stored(client, ch, 'wamid.X')).toEqual(before);
        expect(resync.syncOrEnqueue).not.toHaveBeenCalled();
      }));

    it('without an attachment it records the placeholder kind', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const { service } = build(db);
        await service.importDms(workspaceId, ch, [
          row({ platformItemId: 'wamid.p', text: '' }),
        ]);

        const ok = await service.attachImportedMedia({
          workspaceId,
          channelId: ch,
          platformItemId: 'wamid.p',
          attachment: null,
          kind: 'image',
        });

        expect(ok).toBe(true);
        const r = await stored(client, ch, 'wamid.p');
        expect(r?.metadata.mediaPlaceholder).toEqual({ kind: 'image' });
        expect('attachments' in (r?.metadata ?? {})).toBe(false);
      }));

    it('returns false for an id that was never stored', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const { service } = build(db);
        expect(
          await service.attachImportedMedia({
            workspaceId,
            channelId: ch,
            platformItemId: 'wamid.nope',
            attachment: null,
            kind: null,
          }),
        ).toBe(false);
        expect(await countRows(client, ch)).toBe(0);
      }));
  });

  describe('editDmByPlatformItemId', () => {
    it('replaces the text and stamps metadata.editedAt, keeping the rest', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const { service, emitter, resync } = build(db);
        const delivery = { state: 'read', at: '2026-12-16T10:05:00.000Z' };
        await service.upsertDm({
          workspaceId,
          channelId: ch,
          platform: 'whatsapp',
          conversationId: CONV,
          platformItemId: 'wamid.E',
          text: 'before',
          fromMe: true,
          platformCreatedAt: at(1),
          metadata: { delivery },
        });
        resync.syncOrEnqueue.mockClear();
        emitter.emit.mockClear();

        const editedAt = new Date('2026-12-17T10:00:00.000Z');
        const ok = await service.editDmByPlatformItemId({
          workspaceId,
          channelId: ch,
          platformItemId: 'wamid.E',
          text: 'after',
          editedAt,
        });

        expect(ok).toBe(true);
        const r = await stored(client, ch, 'wamid.E');
        expect(r?.text).toBe('after');
        expect(r?.metadata.editedAt).toBe('2026-12-17T10:00:00.000Z');
        expect(r?.metadata.delivery).toEqual(delivery);
        expect(resync.syncOrEnqueue).toHaveBeenCalledTimes(1);
        expect(emitter.emit).toHaveBeenCalledWith(
          workspaceId,
          'inbox.item.updated',
          expect.objectContaining({ channelId: ch }),
        );
      }));

    it('never brings back a revoked message: an edit after the revoke returns false', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const { service } = build(db);
        await service.upsertDm({
          workspaceId,
          channelId: ch,
          platform: 'whatsapp',
          conversationId: CONV,
          platformItemId: 'wamid.R',
          text: 'original',
          platformCreatedAt: at(1),
        });
        expect(
          await service.softDeleteDmByPlatformItemId({
            workspaceId,
            channelId: ch,
            platformItemId: 'wamid.R',
          }),
        ).toBe(true);
        const afterRevoke = await stored(client, ch, 'wamid.R');

        const ok = await service.editDmByPlatformItemId({
          workspaceId,
          channelId: ch,
          platformItemId: 'wamid.R',
          text: 'late edit',
          editedAt: at(5),
        });

        expect(ok).toBe(false);
        const r = await stored(client, ch, 'wamid.R');
        expect(r?.text).toBe('[deleted]');
        expect(r?.metadata.deletedAt).toBe(afterRevoke?.metadata.deletedAt);
        expect('editedAt' in (r?.metadata ?? {})).toBe(false);
      }));

    it('returns false for an unknown id and never creates a row', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const { service } = build(db);
        expect(
          await service.editDmByPlatformItemId({
            workspaceId,
            channelId: ch,
            platformItemId: 'wamid.nope',
            text: 'x',
            editedAt: at(1),
          }),
        ).toBe(false);
        expect(await countRows(client, ch)).toBe(0);
      }));
  });
});
