import type { PoolClient } from 'pg';
import {
  describeInboxDb,
  seedChannel,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';
import { KnownPeopleSyncService } from './known-people-sync.service';
import { CONTACT_CAP } from './lib/contact-rules';

const MIGRATIONS = [
  '0113_whatsapp_contacts.sql',
  '0114_whatsapp_contact_consents.sql',
  '0116_contacts.sql',
  '0117_contact_suppressions.sql',
];

let threadSeq = 100;

async function chat(
  client: PoolClient,
  p: {
    workspaceId: string;
    channelId: number;
    key: string;
    name: string | null;
    platform?: string;
    group?: boolean;
    at?: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO inbox_conversations
       (workspace_id, channel_id, platform, kind, thread_key, participant_name,
        last_message_at, is_group)
     VALUES ($1, $2, $3, 'dm', $4, $5, $6, $7)`,
    [
      p.workspaceId,
      p.channelId,
      p.platform ?? 'whatsapp',
      `${p.channelId}:${++threadSeq}:${p.key}`,
      p.name,
      p.at ?? '2026-12-01T10:00:00.000Z',
      p.group ?? false,
    ],
  );
}

async function business(
  client: PoolClient,
  channelId: number,
  waId: string | null,
  name: string | null,
  removed = false,
): Promise<void> {
  await client.query(
    `INSERT INTO whatsapp_contacts
       (channel_id, contact_key, wa_id, user_id, full_name, removed_at, source_at)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::boolean THEN now() END, now())`,
    [
      channelId,
      waId ?? `US.${++threadSeq}`,
      waId,
      waId ? null : `US.${threadSeq}`,
      name,
      removed,
    ],
  );
}

interface Stored {
  name: string | null;
  phone_e164: string | null;
  source: string;
  tags: string[];
}

async function stored(
  client: PoolClient,
  workspaceId: string,
): Promise<Stored[]> {
  const r = await client.query<Stored>(
    `SELECT name, phone_e164, source, tags FROM contacts
      WHERE workspace_id = $1 ORDER BY phone_e164`,
    [workspaceId],
  );
  return r.rows;
}

describeInboxDb('KnownPeopleSyncService (real Postgres)', () => {
  it('mirrors WhatsApp DM chats and live business contacts; the business-app name wins for the same phone', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923001111111',
        name: '  Chat Only ',
      });
      await business(client, ch, '923002222222', ' Biz Only ');
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923003333333',
        name: 'Chat Name',
      });
      await business(client, ch, '923003333333', 'Biz Name');
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923004444444',
        name: '   ',
      });

      const svc = new KnownPeopleSyncService(db);
      expect(await svc.syncNow(workspaceId)).toBe(4);
      expect(await stored(client, workspaceId)).toEqual([
        {
          name: 'Chat Only',
          phone_e164: '+923001111111',
          source: 'inbox',
          tags: [],
        },
        {
          name: 'Biz Only',
          phone_e164: '+923002222222',
          source: 'business_app',
          tags: [],
        },
        {
          name: 'Biz Name',
          phone_e164: '+923003333333',
          source: 'business_app',
          tags: [],
        },
        { name: null, phone_e164: '+923004444444', source: 'inbox', tags: [] },
      ]);
      // A second run finds nothing new.
      expect(await svc.syncNow(workspaceId)).toBe(0);
    }, MIGRATIONS));

  it('a blank business-app name does not beat a named chat; the winning row gives the source (inbox)', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      await business(client, ch, '923001111111', '   ');
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923001111111',
        name: 'Ali',
      });
      // A named business-app row still beats a named chat row.
      await business(client, ch, '923002222222', 'Biz');
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923002222222',
        name: 'Chat',
      });

      const svc = new KnownPeopleSyncService(db);
      expect(await svc.syncNow(workspaceId)).toBe(2);
      expect(await stored(client, workspaceId)).toEqual([
        { name: 'Ali', phone_e164: '+923001111111', source: 'inbox', tags: [] },
        {
          name: 'Biz',
          phone_e164: '+923002222222',
          source: 'business_app',
          tags: [],
        },
      ]);
    }, MIGRATIONS));

  it('skips BSUID-only rows, groups, removed business contacts, other platforms, malformed numbers and other workspaces', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const other = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      const otherCh = await seedChannel(client, other.workspaceId, 'whatsapp');

      await chat(client, {
        workspaceId,
        channelId: ch,
        key: 'US.13491208655302741918',
        name: 'Bsuid',
      });
      await business(client, ch, null, 'Bsuid business');
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923001111111',
        name: 'Group',
        group: true,
      });
      await business(client, ch, '923002222222', 'Removed', true);
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923003333333',
        name: 'Instagram',
        platform: 'instagram',
      });
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '12345',
        name: 'Too short',
      });
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '0923004444444',
        name: 'Leading zero',
      });
      await business(client, ch, '1234567890123456', 'Too long');
      await chat(client, {
        workspaceId: other.workspaceId,
        channelId: otherCh,
        key: '923005555555',
        name: 'Elsewhere',
      });
      await business(client, otherCh, '923006666666', 'Elsewhere business');
      // The one that counts.
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923007777777',
        name: 'Real',
      });

      const svc = new KnownPeopleSyncService(db);
      expect(await svc.syncNow(workspaceId)).toBe(1);
      expect(await stored(client, workspaceId)).toEqual([
        {
          name: 'Real',
          phone_e164: '+923007777777',
          source: 'inbox',
          tags: [],
        },
      ]);
      // The other workspace is untouched until it syncs itself.
      expect(await stored(client, other.workspaceId)).toEqual([]);
    }, MIGRATIONS));

  it('never changes an existing contact: the phone keeps its name, tags and source', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      await client.query(
        `INSERT INTO contacts (workspace_id, name, phone_e164, email, tags, source)
         VALUES ($1, 'Mine', '+923001111111', 'm@example.test', ARRAY['VIP'], 'manual')`,
        [workspaceId],
      );
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923001111111',
        name: 'Theirs',
      });
      await business(client, ch, '923001111111', 'Business theirs');

      const svc = new KnownPeopleSyncService(db);
      expect(await svc.syncNow(workspaceId)).toBe(0);
      const rows = await client.query(
        `SELECT name, email, tags, source FROM contacts WHERE workspace_id = $1`,
        [workspaceId],
      );
      expect(rows.rows).toEqual([
        {
          name: 'Mine',
          email: 'm@example.test',
          tags: ['VIP'],
          source: 'manual',
        },
      ]);
    }, MIGRATIONS));

  it('skips a suppressed phone; a suppression in another workspace has no effect', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const other = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923001111111',
        name: 'Deleted',
      });
      await business(client, ch, '923002222222', 'Deleted business');
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923003333333',
        name: 'Suppressed elsewhere',
      });
      await client.query(
        `INSERT INTO contact_suppressions (workspace_id, phone_e164)
         VALUES ($1, '+923001111111'), ($1, '+923002222222'),
                ($2, '+923003333333')`,
        [workspaceId, other.workspaceId],
      );

      const svc = new KnownPeopleSyncService(db);
      expect(await svc.syncNow(workspaceId)).toBe(1);
      expect(await stored(client, workspaceId)).toEqual([
        {
          name: 'Suppressed elsewhere',
          phone_e164: '+923003333333',
          source: 'inbox',
          tags: [],
        },
      ]);
    }, MIGRATIONS));

  // inbox_conversations.participant_name is unbounded text; contacts.name is
  // varchar(255). (whatsapp_contacts.full_name is itself varchar(255).)
  it('a chat name over 255 characters is mirrored cut to 255, and the rest still sync', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923001111111',
        name: `  ${'a'.repeat(300)}  `,
      });
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923002222222',
        name: 'ب'.repeat(300),
      });
      await chat(client, {
        workspaceId,
        channelId: ch,
        key: '923003333333',
        name: 'Short',
      });

      const svc = new KnownPeopleSyncService(db);
      expect(await svc.syncNow(workspaceId)).toBe(3);
      expect(await stored(client, workspaceId)).toEqual([
        {
          name: 'a'.repeat(255),
          phone_e164: '+923001111111',
          source: 'inbox',
          tags: [],
        },
        {
          name: 'ب'.repeat(255),
          phone_e164: '+923002222222',
          source: 'inbox',
          tags: [],
        },
        {
          name: 'Short',
          phone_e164: '+923003333333',
          source: 'inbox',
          tags: [],
        },
      ]);
    }, MIGRATIONS));

  it('at CAP - 1 it inserts exactly 1 (the lowest phone), and at the cap it inserts none', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'whatsapp');
      await client.query(
        `INSERT INTO contacts (workspace_id, name, phone_e164, source)
         SELECT $1, 'Seed ' || g, '+1555' || lpad(g::text, 8, '0'), 'manual'
           FROM generate_series(1, $2::int) g`,
        [workspaceId, CONTACT_CAP - 1],
      );
      for (const key of ['923003333333', '923001111111', '923002222222']) {
        await chat(client, { workspaceId, channelId: ch, key, name: key });
      }

      const svc = new KnownPeopleSyncService(db);
      expect(await svc.syncNow(workspaceId)).toBe(1);
      const count = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM contacts WHERE workspace_id = $1`,
        [workspaceId],
      );
      expect(count.rows[0].n).toBe(CONTACT_CAP);
      const added = await client.query<{ phone_e164: string }>(
        `SELECT phone_e164 FROM contacts
          WHERE workspace_id = $1 AND source = 'inbox'`,
        [workspaceId],
      );
      expect(added.rows).toEqual([{ phone_e164: '+923001111111' }]);

      // Full: nothing more goes in, and it is not an error.
      expect(await svc.syncNow(workspaceId)).toBe(0);
    }, MIGRATIONS));
});
