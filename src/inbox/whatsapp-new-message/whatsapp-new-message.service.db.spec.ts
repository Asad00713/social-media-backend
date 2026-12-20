import { HttpException, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { DbType } from '../../drizzle/db';
import type { ChannelResponseDto } from '../../channels/dto/channel.dto';
import type { ChannelService } from '../../channels/services/channel.service';
import type { WhatsAppService } from '../../channels/services/whatsapp.service';
import { WhatsAppContactConsentsRepository } from '../repositories/whatsapp-contact-consents.repository';
import {
  describeInboxDb,
  seedChannel,
  seedItem,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';
import { WhatsAppNewMessageService } from './whatsapp-new-message.service';

const asType = <T>(impl: object): T => impl as unknown as T;
const EXTRA = [
  '0113_whatsapp_contacts.sql',
  '0114_whatsapp_contact_consents.sql',
  '0116_contacts.sql',
  '0117_contact_suppressions.sql',
];
const NUMBER = '923001234567';

/** The service over the rollback db; channels read from it the same way. */
function build(db: DbType, client: PoolClient) {
  const channels = {
    getWorkspaceChannels: jest.fn(
      async (workspaceId: string, q: { platform?: string }) => {
        const r = await client.query<{
          id: string;
          platform: string;
          platform_account_id: string;
          metadata: Record<string, unknown>;
        }>(
          `SELECT id, platform, platform_account_id, metadata
             FROM social_media_channels
            WHERE workspace_id = $1 AND ($2::text IS NULL OR platform = $2)`,
          [workspaceId, q.platform ?? null],
        );
        return r.rows.map((c) =>
          asType<ChannelResponseDto>({
            id: Number(c.id),
            platform: c.platform,
            platformAccountId: c.platform_account_id,
            metadata: c.metadata ?? {},
          }),
        );
      },
    ),
  };
  return new WhatsAppNewMessageService(
    db,
    asType<ChannelService>(channels),
    asType<WhatsAppService>({ getMessagingHealth: jest.fn() }),
    new WhatsAppContactConsentsRepository(db),
  );
}

async function seedWa(client: PoolClient, workspaceId: string) {
  const channelId = await seedChannel(client, workspaceId, 'whatsapp');
  await client.query(
    `UPDATE social_media_channels SET metadata = $2::jsonb WHERE id = $1`,
    [
      channelId,
      JSON.stringify({
        phoneNumberId: '106',
        displayPhoneNumber: '15550783881',
      }),
    ],
  );
  return channelId;
}

async function seedChat(
  client: PoolClient,
  p: {
    workspaceId: string;
    channelId: number;
    key: string;
    name?: string | null;
    archived?: boolean;
    at?: Date;
    kind?: 'dm' | 'comment_thread';
  },
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO inbox_conversations
       (workspace_id, channel_id, platform, kind, thread_key, participant_name,
        archived_at, last_message_at)
     VALUES ($1, $2, 'whatsapp', $3, $4, $5, $6, $7) RETURNING id`,
    [
      p.workspaceId,
      p.channelId,
      p.kind ?? 'dm',
      `${p.channelId}:106:${p.key}`,
      p.name ?? null,
      p.archived ? new Date() : null,
      p.at ?? new Date(),
    ],
  );
  return r.rows[0].id;
}

async function seedContact(
  client: PoolClient,
  p: {
    channelId: number;
    key: string;
    waId?: string | null;
    userId?: string | null;
    name?: string | null;
    removed?: boolean;
  },
) {
  await client.query(
    `INSERT INTO whatsapp_contacts
       (channel_id, contact_key, wa_id, user_id, full_name, removed_at, source_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [
      p.channelId,
      p.key,
      p.waId === undefined ? p.key : p.waId,
      p.userId ?? null,
      p.name ?? null,
      p.removed ? new Date() : null,
    ],
  );
}

/** A row of the workspace's own address book (`contacts`), by its id. */
async function seedSaved(
  client: PoolClient,
  workspaceId: string,
  p: {
    name: string | null;
    phone: string | null;
    source: string;
  },
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO contacts (workspace_id, name, phone_e164, email, source)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [
      workspaceId,
      p.name,
      p.phone,
      p.phone === null ? 'someone@example.com' : null,
      p.source,
    ],
  );
  return r.rows[0].id;
}

async function counts(client: PoolClient) {
  const r = await client.query<{ c: string; k: string; i: string; n: string }>(
    `SELECT (SELECT count(*) FROM inbox_conversations) AS c,
            (SELECT count(*) FROM whatsapp_contact_consents) AS k,
            (SELECT count(*) FROM inbox_items) AS i,
            (SELECT count(*) FROM whatsapp_contacts) AS n`,
  );
  return r.rows[0];
}

async function issueOf(p: Promise<unknown>) {
  const err: unknown = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(HttpException);
  expect((err as HttpException).getStatus()).toBe(422);
  return (err as HttpException).getResponse() as {
    details: { issues: { path: string; rule: string; message: string }[] };
  };
}

describeInboxDb('WhatsAppNewMessageService.resolve (real SQL)', () => {
  it('no chat: the new thread key ends in bare digits, nothing is written', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      const svc = build(db, client);
      const before = await counts(client);

      const res = await svc.resolve(workspaceId, {
        channelId: ch,
        phone: '+92 300 1234567',
      });
      await svc.resolve(workspaceId, { channelId: ch, phone: `+${NUMBER}` });

      expect(res).toEqual({
        phone: `+${NUMBER}`,
        threadKey: `${ch}:106:${NUMBER}`,
        conversationId: null,
        name: null,
        consent: null,
        needsConsent: true,
      });
      expect(res.threadKey.split(':').pop()).toMatch(/^\d+$/);
      expect(await counts(client)).toEqual(before);
    }, EXTRA));

  it('an existing chat on the number: its id, no consent needed', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      const id = await seedChat(client, {
        workspaceId,
        channelId: ch,
        key: NUMBER,
        name: 'Pablo Ruiz',
      });
      await seedItem(client, {
        workspaceId,
        channelId: ch,
        platform: 'whatsapp',
        type: 'dm',
        conversationId: `106:${NUMBER}`,
        platformCreatedAt: new Date(),
      });

      const res = await build(db, client).resolve(workspaceId, {
        channelId: ch,
        phone: `+${NUMBER}`,
      });
      expect(res).toMatchObject({
        conversationId: id,
        threadKey: `${ch}:106:${NUMBER}`,
        name: 'Pablo Ruiz',
        needsConsent: false,
      });
    }, EXTRA));

  it('a chat keyed by the contact’s BSUID is found through the contact', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      await seedContact(client, {
        channelId: ch,
        key: NUMBER,
        userId: 'PK.1',
        name: 'Saved Name',
      });
      const id = await seedChat(client, {
        workspaceId,
        channelId: ch,
        key: 'PK.1',
      });

      const res = await build(db, client).resolve(workspaceId, {
        channelId: ch,
        phone: `+${NUMBER}`,
      });
      expect(res).toMatchObject({
        conversationId: id,
        threadKey: `${ch}:106:PK.1`,
        name: 'Saved Name',
        needsConsent: false,
      });
    }, EXTRA));

  it('an archived chat is still found', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      const id = await seedChat(client, {
        workspaceId,
        channelId: ch,
        key: NUMBER,
        archived: true,
      });
      const res = await build(db, client).resolve(workspaceId, {
        channelId: ch,
        phone: `+${NUMBER}`,
      });
      expect(res.conversationId).toBe(id);
    }, EXTRA));

  it('a chat on another channel of the workspace is not this one', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      const other = await seedWa(client, workspaceId);
      await seedChat(client, { workspaceId, channelId: other, key: NUMBER });
      const res = await build(db, client).resolve(workspaceId, {
        channelId: ch,
        phone: `+${NUMBER}`,
      });
      expect(res).toMatchObject({
        conversationId: null,
        threadKey: `${ch}:106:${NUMBER}`,
        needsConsent: true,
      });
    }, EXTRA));

  it('the channel’s own number is refused (phone.self)', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      const body = await issueOf(
        build(db, client).resolve(workspaceId, {
          channelId: ch,
          phone: '+15550783881',
        }),
      );
      expect(body.details.issues).toEqual([
        {
          path: 'phone',
          rule: 'phone.self',
          message:
            'That’s your own WhatsApp number. Enter the customer’s number.',
        },
      ]);
    }, EXTRA));

  it('a number without its country code is refused (phone.invalid)', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      const body = await issueOf(
        build(db, client).resolve(workspaceId, {
          channelId: ch,
          phone: '03001234567',
        }),
      );
      expect(body.details.issues).toEqual([
        {
          path: 'phone',
          rule: 'phone.invalid',
          message: 'Enter a valid phone number with its country code.',
        },
      ]);
    }, EXTRA));

  it('another workspace’s channel is a 404', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const theirs = await seedWorkspace(client);
      const ch = await seedWa(client, theirs.workspaceId);
      await seedChat(client, {
        workspaceId: theirs.workspaceId,
        channelId: ch,
        key: NUMBER,
      });
      const err: unknown = await build(db, client)
        .resolve(workspaceId, { channelId: ch, phone: `+${NUMBER}` })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NotFoundException);
      expect((err as Error).message).toBe('Channel not found in workspace');
    }, EXTRA));

  it('a non-WhatsApp channel of the workspace is a 404', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'instagram');
      await expect(
        build(db, client).resolve(workspaceId, {
          channelId: ch,
          phone: `+${NUMBER}`,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    }, EXTRA));
});

describeInboxDb('WhatsAppNewMessageService.recordConsent (real SQL)', () => {
  it('stores the consent under the bare digits resolve keys by', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      const svc = build(db, client);

      const saved = await svc.recordConsent(workspaceId, ownerId, {
        channelId: ch,
        phone: '+92 300 1234567',
      });
      expect(saved.byUserId).toBe(ownerId);
      expect(typeof saved.at).toBe('string');

      const r = await client.query<{ contact_key: string }>(
        'SELECT contact_key FROM whatsapp_contact_consents WHERE channel_id = $1',
        [ch],
      );
      expect(r.rows).toEqual([{ contact_key: NUMBER }]);

      const res = await svc.resolve(workspaceId, {
        channelId: ch,
        phone: `+${NUMBER}`,
      });
      expect(res.consent).toEqual({ at: saved.at, byUserId: ownerId });
      expect(res.needsConsent).toBe(false);
      expect(res.threadKey.split(':').pop()).toBe(r.rows[0].contact_key);
    }, EXTRA));

  it('runs the channel and number checks first', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      await issueOf(
        build(db, client).recordConsent(workspaceId, ownerId, {
          channelId: ch,
          phone: '+15550783881',
        }),
      );
      expect((await counts(client)).k).toBe('0');
    }, EXTRA));
});

describeInboxDb('WhatsAppNewMessageService.contacts (real SQL)', () => {
  it('an Inbox chat and a Business-app contact on one number: one item', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      const id = await seedChat(client, {
        workspaceId,
        channelId: ch,
        key: NUMBER,
        name: 'Pablo Ruiz',
      });
      await seedContact(client, { channelId: ch, key: NUMBER, name: 'Pablo' });

      const { items } = await build(db, client).contacts(
        workspaceId,
        ch,
        undefined,
      );
      expect(items).toEqual([
        {
          key: `${ch}:106:${NUMBER}`,
          name: 'Pablo Ruiz',
          phone: `+${NUMBER}`,
          source: 'inbox',
          conversationId: id,
        },
      ]);
    }, EXTRA));

  it('lists Inbox chats newest first, then contacts by name', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      await seedChat(client, {
        workspaceId,
        channelId: ch,
        key: '441111111111',
        at: new Date(Date.now() - 60_000),
      });
      await seedChat(client, { workspaceId, channelId: ch, key: 'PK.9' });
      await seedContact(client, { channelId: ch, key: '15552222222' });
      await seedContact(client, {
        channelId: ch,
        key: '15553333333',
        name: 'Zed',
      });
      await seedContact(client, {
        channelId: ch,
        key: '15554444444',
        name: 'Amy',
      });

      const { items } = await build(db, client).contacts(
        workspaceId,
        ch,
        undefined,
      );
      expect(items.map((i) => [i.source, i.phone, i.name])).toEqual([
        ['inbox', null, null],
        ['inbox', '+441111111111', null],
        ['business_app', '+15554444444', 'Amy'],
        ['business_app', '+15553333333', 'Zed'],
        ['business_app', '+15552222222', null],
      ]);
    }, EXTRA));

  it('BSUID-only, removed and other-channel contacts are not listed', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      const other = await seedWa(client, workspaceId);
      await seedContact(client, {
        channelId: ch,
        key: 'PK.2',
        waId: null,
        userId: 'PK.2',
        name: 'No Number',
      });
      await seedContact(client, {
        channelId: ch,
        key: '15550000001',
        name: 'Gone',
        removed: true,
      });
      await seedContact(client, {
        channelId: other,
        key: '15550000002',
        name: 'Elsewhere',
      });
      await seedChat(client, {
        workspaceId,
        channelId: ch,
        key: '15550000003',
        kind: 'comment_thread',
      });

      const { items } = await build(db, client).contacts(
        workspaceId,
        ch,
        undefined,
      );
      expect(items).toEqual([]);
    }, EXTRA));

  it('q matches a name, case-insensitively', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      await seedContact(client, {
        channelId: ch,
        key: '15550000001',
        name: 'Pablo Ruiz',
      });
      await seedContact(client, {
        channelId: ch,
        key: '15550000002',
        name: 'Maria',
      });
      await seedChat(client, {
        workspaceId,
        channelId: ch,
        key: '15550000003',
        name: 'Ana',
      });

      const { items } = await build(db, client).contacts(
        workspaceId,
        ch,
        '  pab ',
      );
      expect(items.map((i) => i.name)).toEqual(['Pablo Ruiz']);
    }, EXTRA));

  it('q matches the digits of a number, in chats and contacts', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      await seedChat(client, { workspaceId, channelId: ch, key: NUMBER });
      await seedContact(client, {
        channelId: ch,
        key: '923009999999',
        name: 'Bilal',
      });
      await seedContact(client, {
        channelId: ch,
        key: '15550000002',
        name: 'Maria',
      });

      const { items } = await build(db, client).contacts(
        workspaceId,
        ch,
        '+92 300',
      );
      expect(items.map((i) => i.phone)).toEqual([
        `+${NUMBER}`,
        '+923009999999',
      ]);
    }, EXTRA));

  it('q “%” or “_” matches only itself', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      await seedContact(client, {
        channelId: ch,
        key: '15550000001',
        name: 'Pablo',
      });
      await seedChat(client, {
        workspaceId,
        channelId: ch,
        key: '15550000002',
        name: 'Ana',
      });
      const svc = build(db, client);

      expect((await svc.contacts(workspaceId, ch, '%')).items).toEqual([]);
      expect((await svc.contacts(workspaceId, ch, '_')).items).toEqual([]);
      await seedContact(client, {
        channelId: ch,
        key: '15550000003',
        name: '100% Real',
      });
      const { items } = await svc.contacts(workspaceId, ch, '%');
      expect(items.map((i) => i.name)).toEqual(['100% Real']);
    }, EXTRA));

  it('returns at most 20 items', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      for (let n = 0; n < 3; n++) {
        await seedChat(client, {
          workspaceId,
          channelId: ch,
          key: `1555100000${n}`,
        });
      }
      for (let n = 10; n < 35; n++) {
        await seedContact(client, {
          channelId: ch,
          key: `15552000${n}`,
          name: `Contact ${n}`,
        });
      }
      const { items } = await build(db, client).contacts(
        workspaceId,
        ch,
        undefined,
      );
      expect(items).toHaveLength(20);
      expect(items.filter((i) => i.source === 'inbox')).toHaveLength(3);
    }, EXTRA));

  it('another workspace’s channel is a 404', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const theirs = await seedWorkspace(client);
      const ch = await seedWa(client, theirs.workspaceId);
      await expect(
        build(db, client).contacts(workspaceId, ch, undefined),
      ).rejects.toBeInstanceOf(NotFoundException);
    }, EXTRA));

  it('a saved contact appears after chats, before Business-app contacts, as source contacts', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      const chatId = await seedChat(client, {
        workspaceId,
        channelId: ch,
        key: '441111111111',
        name: 'Chat Person',
      });
      await seedContact(client, {
        channelId: ch,
        key: '15554444444',
        name: 'Amy Business',
      });
      const zed = await seedSaved(client, workspaceId, {
        name: 'Zed Saved',
        phone: '+15556666666',
        source: 'manual',
      });
      const bea = await seedSaved(client, workspaceId, {
        name: 'bea Saved',
        phone: '+15557777777',
        source: 'csv',
      });
      await seedSaved(client, workspaceId, {
        name: 'Email Only',
        phone: null,
        source: 'manual',
      });

      const { items } = await build(db, client).contacts(
        workspaceId,
        ch,
        undefined,
      );
      expect(items).toEqual([
        {
          key: `${ch}:106:441111111111`,
          name: 'Chat Person',
          phone: '+441111111111',
          source: 'inbox',
          conversationId: chatId,
        },
        {
          key: bea,
          name: 'bea Saved',
          phone: '+15557777777',
          source: 'contacts',
          conversationId: null,
        },
        {
          key: zed,
          name: 'Zed Saved',
          phone: '+15556666666',
          source: 'contacts',
          conversationId: null,
        },
        {
          key: '15554444444',
          name: 'Amy Business',
          phone: '+15554444444',
          source: 'business_app',
          conversationId: null,
        },
      ]);
    }, EXTRA));

  it('a saved contact whose number a chat already covers is left out', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      await seedChat(client, {
        workspaceId,
        channelId: ch,
        key: NUMBER,
        name: 'Pablo Chat',
      });
      await seedSaved(client, workspaceId, {
        name: 'Pablo Saved',
        phone: `+${NUMBER}`,
        source: 'manual',
      });

      const { items } = await build(db, client).contacts(
        workspaceId,
        ch,
        undefined,
      );
      expect(items.map((i) => [i.source, i.name])).toEqual([
        ['inbox', 'Pablo Chat'],
      ]);
    }, EXTRA));

  it('a Business-app contact on a saved contact’s number is left out too', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      await seedContact(client, { channelId: ch, key: NUMBER, name: 'Biz' });
      const saved = await seedSaved(client, workspaceId, {
        name: 'Saved',
        phone: `+${NUMBER}`,
        source: 'manual',
      });

      const { items } = await build(db, client).contacts(
        workspaceId,
        ch,
        undefined,
      );
      expect(items.map((i) => [i.source, i.key])).toEqual([
        ['contacts', saved],
      ]);
    }, EXTRA));

  it('a mirrored inbox/business_app contact row is not listed twice', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      await seedContact(client, {
        channelId: ch,
        key: '15554444444',
        name: 'Amy',
      });
      await seedSaved(client, workspaceId, {
        name: 'Amy mirror',
        phone: '+15554444444',
        source: 'business_app',
      });
      await seedSaved(client, workspaceId, {
        name: 'Chat mirror',
        phone: '+15559999999',
        source: 'inbox',
      });

      const { items } = await build(db, client).contacts(
        workspaceId,
        ch,
        undefined,
      );
      expect(items.map((i) => [i.source, i.name])).toEqual([
        ['business_app', 'Amy'],
      ]);
    }, EXTRA));

  it('another workspace’s saved contact is never listed', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const theirs = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      await seedSaved(client, theirs.workspaceId, {
        name: 'Theirs',
        phone: '+15558888888',
        source: 'manual',
      });

      const { items } = await build(db, client).contacts(
        workspaceId,
        ch,
        undefined,
      );
      expect(items).toEqual([]);
    }, EXTRA));

  it('q matches a saved contact by name and by number digits', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      const pablo = await seedSaved(client, workspaceId, {
        name: 'Pablo Ruiz',
        phone: '+15550000001',
        source: 'manual',
      });
      const maria = await seedSaved(client, workspaceId, {
        name: 'Maria',
        phone: '+923001234567',
        source: 'manual',
      });
      const svc = build(db, client);

      const byName = await svc.contacts(workspaceId, ch, ' pab');
      expect(byName.items.map((i) => i.key)).toEqual([pablo]);
      const byDigits = await svc.contacts(workspaceId, ch, '+92 300');
      expect(byDigits.items.map((i) => i.key)).toEqual([maria]);
    }, EXTRA));

  it('still 20 at most, chats then saved contacts then Business-app', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedWa(client, workspaceId);
      for (let n = 0; n < 3; n++) {
        await seedChat(client, {
          workspaceId,
          channelId: ch,
          key: `1555100000${n}`,
        });
      }
      // Two saved contacts sit on a chat's number: they are dropped as covered.
      for (let n = 0; n < 2; n++) {
        await seedSaved(client, workspaceId, {
          name: `Covered ${n}`,
          phone: `+1555100000${n}`,
          source: 'manual',
        });
      }
      for (let n = 10; n < 35; n++) {
        await seedSaved(client, workspaceId, {
          name: `Saved ${n}`,
          phone: `+15553000${n}`,
          source: 'manual',
        });
      }
      for (let n = 10; n < 35; n++) {
        await seedContact(client, {
          channelId: ch,
          key: `15552000${n}`,
          name: `Contact ${n}`,
        });
      }

      const { items } = await build(db, client).contacts(
        workspaceId,
        ch,
        undefined,
      );
      expect(items).toHaveLength(20);
      expect(items.filter((i) => i.source === 'inbox')).toHaveLength(3);
      expect(items.filter((i) => i.source === 'contacts')).toHaveLength(17);
      expect(items.filter((i) => i.source === 'business_app')).toHaveLength(0);
    }, EXTRA));
});
