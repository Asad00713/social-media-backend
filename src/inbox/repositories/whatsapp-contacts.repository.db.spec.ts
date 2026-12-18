// The WhatsApp Business app address book against a real, LOCAL Postgres
// (PLANNER_DB_TESTS=1, --runInBand). Every case runs in a transaction that is
// rolled back; the harness refuses non-local databases and applies
// 0111_whatsapp_contacts.sql twice, which proves it is a no-op the second time.
//
// The invariant under test: whatever order or how often Meta's webhooks
// arrive, the stored contact reflects the NEWEST event, and a removed
// contact has no name.

import type { ParsedContact } from '../../channels/services/whatsapp-coexistence-webhook.util';
import {
  describeInboxDb,
  seedChannel,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';
import { WhatsAppContactsRepository } from './whatsapp-contacts.repository';

const MIGRATION = ['0111_whatsapp_contacts.sql'];
const T0 = new Date('2026-12-17T10:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

const contact = (
  over: Partial<ParsedContact> & { at: Date },
): ParsedContact => ({
  action: 'add',
  contactKey: '16505551234',
  waId: '16505551234',
  userId: 'US.1',
  fullName: 'Pablo Morales',
  firstName: 'Pablo',
  ...over,
});

describeInboxDb('WhatsAppContactsRepository (migration 0111)', () => {
  it('keeps the newest name: an older add that arrives late does not apply', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const repo = new WhatsAppContactsRepository(db);

      const first = await repo.upsertMany(channelId, [
        contact({ at: at(2), fullName: 'Pablo T2' }),
      ]);
      const late = await repo.upsertMany(channelId, [
        contact({ at: at(1), fullName: 'Pablo T1' }),
      ]);

      expect(first).toHaveLength(1);
      expect(late).toEqual([]);
      expect(
        (await repo.namesFor(channelId, ['16505551234'])).get('16505551234'),
      ).toBe('Pablo T2');
    }, MIGRATION);
  });

  it('a replay of the same event applies again and changes nothing', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const repo = new WhatsAppContactsRepository(db);

      const c = contact({ at: at(1) });
      await repo.upsertMany(channelId, [c]);
      const again = await repo.upsertMany(channelId, [c]);

      expect(again).toHaveLength(1);
      const rows = await client.query(
        'SELECT 1 FROM whatsapp_contacts WHERE channel_id = $1',
        [channelId],
      );
      expect(rows.rowCount).toBe(1);
    }, MIGRATION);
  });

  it('a remove drops the name, an older add cannot bring it back, a newer add does', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const repo = new WhatsAppContactsRepository(db);
      const key = ['16505551234'];

      await repo.upsertMany(channelId, [contact({ at: at(2) })]);
      expect((await repo.namesFor(channelId, key)).size).toBe(1);

      await repo.upsertMany(channelId, [
        contact({
          action: 'remove',
          at: at(3),
          fullName: null,
          firstName: null,
        }),
      ]);
      expect((await repo.namesFor(channelId, key)).size).toBe(0);
      const removed = await client.query(
        `SELECT full_name, first_name, removed_at FROM whatsapp_contacts
          WHERE channel_id = $1`,
        [channelId],
      );
      expect(removed.rows[0].full_name).toBeNull();
      expect(removed.rows[0].first_name).toBeNull();
      expect(new Date(removed.rows[0].removed_at).getTime()).toBe(
        at(3).getTime(),
      );

      // An add older than the remove must not resurrect the contact.
      const stale = await repo.upsertMany(channelId, [contact({ at: at(2) })]);
      expect(stale).toEqual([]);
      expect((await repo.namesFor(channelId, key)).size).toBe(0);

      await repo.upsertMany(channelId, [
        contact({ at: at(4), fullName: 'Pablo Back' }),
      ]);
      expect((await repo.namesFor(channelId, key)).get('16505551234')).toBe(
        'Pablo Back',
      );
      const back = await client.query(
        'SELECT removed_at FROM whatsapp_contacts WHERE channel_id = $1',
        [channelId],
      );
      expect(back.rows[0].removed_at).toBeNull();
    }, MIGRATION);
  });

  it('finds a name by contact key, wa_id or user_id, and only the keys asked for', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const repo = new WhatsAppContactsRepository(db);
      await repo.upsertMany(channelId, [
        contact({ at: at(1) }),
        contact({
          at: at(1),
          contactKey: '4915112345678',
          waId: '4915112345678',
          userId: null,
          fullName: 'Other',
        }),
      ]);

      const byUser = await repo.namesFor(channelId, ['US.1']);
      expect([...byUser.entries()]).toEqual([['US.1', 'Pablo Morales']]);

      const both = await repo.namesFor(channelId, [
        '16505551234',
        'US.1',
        '000',
      ]);
      expect(both.get('16505551234')).toBe('Pablo Morales');
      expect(both.get('US.1')).toBe('Pablo Morales');
      expect(both.has('000')).toBe(false);
      expect(both.has('4915112345678')).toBe(false);

      expect((await repo.namesFor(channelId, [])).size).toBe(0);
    }, MIGRATION);
  });

  it('keeps a contact of one channel out of another channel', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const a = await seedChannel(client, workspaceId, 'whatsapp');
      const b = await seedChannel(client, workspaceId, 'whatsapp');
      const repo = new WhatsAppContactsRepository(db);
      await repo.upsertMany(a, [contact({ at: at(1) })]);

      expect((await repo.namesFor(a, ['16505551234'])).size).toBe(1);
      expect((await repo.namesFor(b, ['16505551234'])).size).toBe(0);
    }, MIGRATION);
  });

  it('two events for one contact in one call collapse to the newest', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const repo = new WhatsAppContactsRepository(db);

      const applied = await repo.upsertMany(channelId, [
        contact({ at: at(2), fullName: 'Newer' }),
        contact({ at: at(1), fullName: 'Older' }),
      ]);

      expect(applied.map((c) => c.fullName)).toEqual(['Newer']);
      expect(
        (await repo.namesFor(channelId, ['16505551234'])).get('16505551234'),
      ).toBe('Newer');
    }, MIGRATION);
  });

  it('an event without a phone or user id keeps what is stored', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const repo = new WhatsAppContactsRepository(db);

      await repo.upsertMany(channelId, [contact({ at: at(1) })]);
      await repo.upsertMany(channelId, [
        contact({ at: at(2), userId: null, fullName: 'Renamed' }),
      ]);

      const r = await client.query(
        'SELECT user_id, full_name FROM whatsapp_contacts WHERE channel_id = $1',
        [channelId],
      );
      expect(r.rows[0]).toEqual({ user_id: 'US.1', full_name: 'Renamed' });
    }, MIGRATION);
  });

  it('a channel deleted for good takes its contacts with it', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const repo = new WhatsAppContactsRepository(db);
      await repo.upsertMany(channelId, [contact({ at: at(1) })]);

      await client.query('DELETE FROM social_media_channels WHERE id = $1', [
        channelId,
      ]);
      const r = await client.query(
        'SELECT 1 FROM whatsapp_contacts WHERE channel_id = $1',
        [channelId],
      );
      expect(r.rowCount).toBe(0);
    }, MIGRATION);
  });
});
