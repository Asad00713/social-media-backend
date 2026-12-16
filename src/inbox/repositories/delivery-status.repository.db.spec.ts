// WhatsApp delivery receipts against a real, LOCAL Postgres
// (PLANNER_DB_TESTS=1, --runInBand). Every case runs in a transaction that is
// rolled back; the harness refuses non-local databases.
//
// The invariant under test (BE-3 review focus 1): the stored state never goes
// backwards, whatever order or how often Meta's webhooks arrive, and a
// re-upsert of an already-stored message never resets it.

// InboxService writes through the module-level `db`. Point that at the
// rollback harness connection for the duration of each test (only the
// upsertDm cases need it; the repository takes its db explicitly).
const mockHolder: { db: any } = { db: null };
jest.mock('../../drizzle/db', () => ({
  db: new Proxy(
    {},
    {
      get: (_t, prop) => mockHolder.db[prop as string],
    },
  ),
}));

import type { PoolClient } from 'pg';
import type { DbType } from '../../drizzle/db';
import type { DeliveryInfo } from '../conversations/dto/contract';
import { ConversationSyncService } from '../conversations/services/conversation-sync.service';
import { InboxService } from '../inbox.service';
import {
  describeInboxDb,
  seedChannel,
  seedItem,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';
import {
  DELIVERY_ALLOWED_FROM,
  applyDelivery,
  conversationIdOf,
} from './delivery-status.repository';

const EXTRA = [
  '0109_whatsapp_templates_lifecycle.sql',
  '0110_whatsapp_template_notification.sql',
];
const T0 = new Date('2026-12-16T10:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const WAMID = 'wamid.A';
const TEMPLATE = {
  templateId: null,
  name: 'order_update',
  category: 'UTILITY',
  header: null,
  body: 'Your order is ready.',
  footer: null,
  buttons: [],
};

const info = (
  state: DeliveryInfo['state'],
  minutes = 1,
  error: DeliveryInfo['error'] = null,
): DeliveryInfo => ({ state, at: at(minutes).toISOString(), error });

const ERROR: NonNullable<DeliveryInfo['error']> = {
  code: 'US_MARKETING',
  metaCode: 131049,
  title:
    'Not delivered: WhatsApp doesn’t deliver marketing messages to US numbers.',
  detail: 'Meta error 131049. Send a utility template instead.',
};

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
  const { workspaceId, ownerId } = await seedWorkspace(client);
  const channelId = await seedChannel(client, workspaceId, 'whatsapp');
  const base = {
    workspaceId,
    channelId,
    platform: 'whatsapp',
    type: 'dm' as const,
    conversationId: '1010:15550177',
  };
  const outbound = await seedItem(client, {
    ...base,
    platformItemId: WAMID,
    fromMe: true,
    authoredByUserId: ownerId,
    text: 'Your order is ready.',
    platformCreatedAt: at(0),
    metadata: { template: TEMPLATE, delivery: info('sent', 0) },
  });
  return { workspaceId, ownerId, channelId, base, outbound };
}

/** Applies each state in turn and returns what each call reported. */
async function replay(
  db: DbType,
  channelId: number,
  states: Array<DeliveryInfo>,
) {
  const out: Array<string | null> = [];
  for (const delivery of states) {
    const r = await applyDelivery(db, {
      channelId,
      messageId: WAMID,
      delivery,
    });
    out.push(r ? r.id : null);
  }
  return out;
}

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
  return new InboxService(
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
    {} as never, // SendLockService: unused on this path
  );
}

describeInboxDb('applyDelivery (database)', () => {
  it('moves forward: sent, delivered, read; the other metadata keys are untouched', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      const ids = await replay(db, w.channelId, [
        info('sent', 1),
        info('delivered', 2),
        info('read', 3),
      ]);
      expect(ids).toEqual([w.outbound.id, w.outbound.id, w.outbound.id]);
      const md = await metadataOf(client, w.outbound.id);
      expect(md?.delivery).toEqual(info('read', 3));
      expect(md?.template).toEqual(TEMPLATE);
    }));

  it('returns the row that changed: id, workspace and thread key', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      const r = await applyDelivery(db, {
        channelId: w.channelId,
        messageId: WAMID,
        delivery: info('delivered'),
      });
      expect(r).toEqual({
        id: w.outbound.id,
        workspaceId: w.workspaceId,
        threadKey: `${w.channelId}:1010:15550177`,
      });
    }));

  it('read before delivered: the late delivered changes nothing', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      const ids = await replay(db, w.channelId, [
        info('read', 3),
        info('delivered', 2),
        info('sent', 1),
      ]);
      expect(ids).toEqual([w.outbound.id, null, null]);
      expect((await metadataOf(client, w.outbound.id))?.delivery).toEqual(
        info('read', 3),
      );
    }));

  it('a replayed delivered after read returns null and the state stays read', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      await replay(db, w.channelId, [
        info('sent', 1),
        info('delivered', 2),
        info('read', 3),
      ]);
      const again = await applyDelivery(db, {
        channelId: w.channelId,
        messageId: WAMID,
        delivery: info('delivered', 2),
      });
      expect(again).toBeNull();
      expect((await metadataOf(client, w.outbound.id))?.delivery.state).toBe(
        'read',
      );
    }));

  it('sent replayed after read, and failed after read, never lower it', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      await replay(db, w.channelId, [info('read', 3)]);
      const ids = await replay(db, w.channelId, [
        info('sent', 4),
        info('failed', 5, ERROR),
      ]);
      expect(ids).toEqual([null, null]);
      expect(await metadataOf(client, w.outbound.id)).toMatchObject({
        delivery: info('read', 3),
      });
    }));

  it('delivered then failed is failed, with the error object', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      const ids = await replay(db, w.channelId, [
        info('delivered', 2),
        info('failed', 3, ERROR),
      ]);
      expect(ids).toEqual([w.outbound.id, w.outbound.id]);
      expect((await metadataOf(client, w.outbound.id))?.delivery).toEqual(
        info('failed', 3, ERROR),
      );
    }));

  it('nothing moves a failed message: not sent, delivered, read or failed again', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      await replay(db, w.channelId, [info('failed', 3, ERROR)]);
      const ids = await replay(db, w.channelId, [
        info('sent', 4),
        info('delivered', 5),
        info('read', 6),
        info('failed', 7, { ...ERROR, metaCode: 131050 }),
      ]);
      expect(ids).toEqual([null, null, null, null]);
      expect((await metadataOf(client, w.outbound.id))?.delivery).toEqual(
        info('failed', 3, ERROR),
      );
    }));

  it('a duplicate of the same state is allowed and rewrites only `at`', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      await replay(db, w.channelId, [info('delivered', 2)]);
      const [again] = await replay(db, w.channelId, [info('delivered', 3)]);
      expect(again).toBe(w.outbound.id);
      expect((await metadataOf(client, w.outbound.id))?.delivery).toEqual(
        info('delivered', 3),
      );
    }));

  it('an older replay of the same state never moves `at` backwards', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      await replay(db, w.channelId, [info('delivered', 5)]);
      // Same state, earlier time: refused, the stored `at` stays.
      const [older] = await replay(db, w.channelId, [info('delivered', 2)]);
      expect(older).toBeNull();
      expect((await metadataOf(client, w.outbound.id))?.delivery).toEqual(
        info('delivered', 5),
      );
      // The exact same receipt again is allowed (`<=`) and changes nothing.
      const [same] = await replay(db, w.channelId, [info('delivered', 5)]);
      expect(same).toBe(w.outbound.id);
      expect((await metadataOf(client, w.outbound.id))?.delivery).toEqual(
        info('delivered', 5),
      );
      // A later state is not held back by an earlier time: a read stamped
      // before the delivered one still wins on rank.
      const [read] = await replay(db, w.channelId, [info('read', 1)]);
      expect(read).toBe(w.outbound.id);
      expect((await metadataOf(client, w.outbound.id))?.delivery?.state).toBe(
        'read',
      );
    }));

  it('a same-state receipt is taken when the stored delivery has no `at`', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      await client.query(
        `UPDATE inbox_items SET metadata = jsonb_set(metadata, '{delivery}', '{"state":"sent","error":null}'::jsonb) WHERE id = $1`,
        [w.outbound.id],
      );
      const [r] = await replay(db, w.channelId, [info('sent', 1)]);
      expect(r).toBe(w.outbound.id);
      expect((await metadataOf(client, w.outbound.id))?.delivery).toEqual(
        info('sent', 1),
      );
    }));

  it('every (stored, incoming) pair obeys DELIVERY_ALLOWED_FROM', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      const states: Array<DeliveryInfo['state'] | null> = [
        null,
        'sent',
        'delivered',
        'read',
        'failed',
      ];
      for (const stored of states) {
        for (const incoming of ['sent', 'delivered', 'read', 'failed'] as const) {
          // Reset the row to `stored` (no delivery key at all for null).
          await client.query(
            stored === null
              ? `UPDATE inbox_items SET metadata = metadata - 'delivery' WHERE id = $1`
              : `UPDATE inbox_items SET metadata = jsonb_set(metadata, '{delivery}', $2::jsonb) WHERE id = $1`,
            stored === null
              ? [w.outbound.id]
              : [w.outbound.id, JSON.stringify(info(stored, 0))],
          );
          const r = await applyDelivery(db, {
            channelId: w.channelId,
            messageId: WAMID,
            delivery: info(incoming, 9),
          });
          const expected = DELIVERY_ALLOWED_FROM[incoming].includes(stored);
          expect({ stored, incoming, changed: r !== null }).toEqual({
            stored,
            incoming,
            changed: expected,
          });
        }
      }
    }));

  it('the ranking is the pinned one', () => {
    expect(DELIVERY_ALLOWED_FROM).toEqual({
      sent: [null, 'sent'],
      delivered: [null, 'sent', 'delivered'],
      read: [null, 'sent', 'delivered', 'read'],
      failed: [null, 'sent', 'delivered'],
    });
  });

  it('a row whose metadata is NULL takes `sent`', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      await client.query(`UPDATE inbox_items SET metadata = NULL WHERE id = $1`, [
        w.outbound.id,
      ]);
      const r = await applyDelivery(db, {
        channelId: w.channelId,
        messageId: WAMID,
        delivery: info('sent'),
      });
      expect(r?.id).toBe(w.outbound.id);
      expect(await metadataOf(client, w.outbound.id)).toEqual({
        delivery: info('sent'),
      });
    }));

  it('a row with `{}` metadata takes `delivered` straight away', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      await client.query(`UPDATE inbox_items SET metadata = '{}'::jsonb WHERE id = $1`, [
        w.outbound.id,
      ]);
      const r = await applyDelivery(db, {
        channelId: w.channelId,
        messageId: WAMID,
        delivery: info('delivered'),
      });
      expect(r?.id).toBe(w.outbound.id);
    }));

  it('an inbound row with the same wamid is never touched (from_me), nor is another channel’s', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      const otherChannel = await seedChannel(client, w.workspaceId, 'whatsapp');
      const inbound = await seedItem(client, {
        ...w.base,
        platformItemId: 'wamid.IN',
        fromMe: false,
        text: 'hi',
        platformCreatedAt: at(0),
        metadata: { note: 'keep' },
      });
      const sameIdOtherChannel = await seedItem(client, {
        ...w.base,
        channelId: otherChannel,
        platformItemId: WAMID,
        fromMe: true,
        platformCreatedAt: at(0),
        metadata: { delivery: info('sent', 0) },
      });
      // An inbound id sent as a receipt, and our id sent for the wrong channel.
      expect(
        await applyDelivery(db, {
          channelId: w.channelId,
          messageId: 'wamid.IN',
          delivery: info('read'),
        }),
      ).toBeNull();
      const r = await applyDelivery(db, {
        channelId: w.channelId,
        messageId: WAMID,
        delivery: info('read'),
      });
      expect(r?.id).toBe(w.outbound.id);
      expect(await metadataOf(client, inbound.id)).toEqual({ note: 'keep' });
      expect(
        (await metadataOf(client, sameIdOtherChannel.id))?.delivery.state,
      ).toBe('sent');
    }));

  it('an unknown wamid is null, not an error', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      expect(
        await applyDelivery(db, {
          channelId: w.channelId,
          messageId: 'wamid.NOPE',
          delivery: info('read'),
        }),
      ).toBeNull();
      expect((await metadataOf(client, w.outbound.id))?.delivery.state).toBe(
        'sent',
      );
    }));
});

describeInboxDb('conversationIdOf (database)', () => {
  it('finds the conversation of a thread in its own workspace only', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      const other = await seedWorkspace(client);
      const threadKey = `${w.channelId}:1010:15550177`;
      const r = await client.query<{ id: string }>(
        `INSERT INTO inbox_conversations
           (workspace_id, channel_id, platform, kind, thread_key, last_message_at)
         VALUES ($1, $2, 'whatsapp', 'dm', $3, now()) RETURNING id`,
        [w.workspaceId, w.channelId, threadKey],
      );
      expect(
        await conversationIdOf(db, { workspaceId: w.workspaceId, threadKey }),
      ).toBe(r.rows[0].id);
      expect(
        await conversationIdOf(db, {
          workspaceId: other.workspaceId,
          threadKey,
        }),
      ).toBeNull();
      expect(
        await conversationIdOf(db, {
          workspaceId: w.workspaceId,
          threadKey: `${w.channelId}:nope`,
        }),
      ).toBeNull();
    }));
});

describeInboxDb('upsertDm keeps a stored delivery (database)', () => {
  const resend = (w: Awaited<ReturnType<typeof world>>) => ({
    workspaceId: w.workspaceId,
    channelId: w.channelId,
    platform: 'whatsapp' as const,
    conversationId: '1010:15550177',
    platformItemId: WAMID,
    text: 'Your order is ready.',
    fromMe: true,
    platformCreatedAt: at(0),
    authoredByUserId: w.ownerId,
    metadata: { template: TEMPLATE, delivery: info('sent', 0) },
  });

  it('a re-upsert of a read message keeps `read`, and still refreshes the other keys', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      await replay(db, w.channelId, [info('delivered', 2), info('read', 3)]);
      const service = buildService(db);
      await service.upsertDm({
        ...resend(w),
        metadata: {
          template: { ...TEMPLATE, body: 'Refreshed.' },
          delivery: info('sent', 0),
        },
      });
      const md = await metadataOf(client, w.outbound.id);
      expect(md?.delivery).toEqual(info('read', 3));
      expect(md?.template.body).toBe('Refreshed.');
    }));

  it('a re-upsert of a failed message keeps `failed` and its error', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      await replay(db, w.channelId, [info('failed', 3, ERROR)]);
      await buildService(db).upsertDm(resend(w));
      expect((await metadataOf(client, w.outbound.id))?.delivery).toEqual(
        info('failed', 3, ERROR),
      );
    }));

  it('the upsert never lowers the state, so only the conditional UPDATE can raise it', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      const service = buildService(db);
      await replay(db, w.channelId, [info('delivered', 2)]);
      await service.upsertDm(resend(w));
      expect((await metadataOf(client, w.outbound.id))?.delivery.state).toBe(
        'delivered',
      );
      const [raised] = await replay(db, w.channelId, [info('read', 3)]);
      expect(raised).toBe(w.outbound.id);
      await service.upsertDm(resend(w));
      expect((await metadataOf(client, w.outbound.id))?.delivery.state).toBe(
        'read',
      );
    }));

  it('an existing row without a delivery takes the incoming one', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      await client.query(
        `UPDATE inbox_items SET metadata = metadata - 'delivery' WHERE id = $1`,
        [w.outbound.id],
      );
      await buildService(db).upsertDm(resend(w));
      expect((await metadataOf(client, w.outbound.id))?.delivery).toEqual(
        info('sent', 0),
      );
    }));

  it('an existing row with NULL metadata is merged, not wiped', () =>
    withInboxDb(async (db, client) => {
      const w = await world(client);
      await client.query(`UPDATE inbox_items SET metadata = NULL WHERE id = $1`, [
        w.outbound.id,
      ]);
      await buildService(db).upsertDm(resend(w));
      const md = await metadataOf(client, w.outbound.id);
      expect(md?.template.name).toBe('order_update');
      expect(md?.delivery.state).toBe('sent');
    }));
});
