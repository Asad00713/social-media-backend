// Opt-in storage against a real, LOCAL Postgres (PLANNER_DB_TESTS=1,
// --runInBand). Every case runs in a transaction that is rolled back; the
// harness refuses non-local databases and applies its migrations twice, which
// proves 0114 is a no-op the second time.
//
// The invariant under test: the FIRST consent's who and when are what is
// stored, whoever confirms later. (One transaction means now() is the same for
// every statement, so the first consent is seeded at a fixed past time to make
// "kept" distinguishable from "overwritten".)

import {
  describeInboxDb,
  seedChannel,
  seedMember,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';
import {
  findConsent,
  recordConsent,
  WhatsAppContactConsentsRepository,
} from './whatsapp-contact-consents.repository';

const MIGRATIONS = [
  '0113_whatsapp_contacts.sql',
  '0114_whatsapp_contact_consents.sql',
  '0116_contacts.sql',
  '0117_contact_suppressions.sql',
];
const KEY = '923001234567';
const T1 = new Date('2026-12-01T09:00:00.000Z');

describeInboxDb('WhatsApp contact consents (migration 0114)', () => {
  it('keeps the first user and time when a second user confirms later', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId, ownerId: userA } = await seedWorkspace(client);
      const userB = await seedMember(client, workspaceId, 'ADMIN');
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');

      await client.query(
        `INSERT INTO whatsapp_contact_consents
           (channel_id, contact_key, consented_by_user_id, consented_at)
         VALUES ($1, $2, $3, $4)`,
        [channelId, KEY, userA, T1],
      );

      const second = await recordConsent(db, {
        channelId,
        contactKey: KEY,
        userId: userB,
      });
      const found = await findConsent(db, channelId, KEY);

      expect(second).toEqual({ at: T1, byUserId: userA });
      expect(found).toEqual({ at: T1, byUserId: userA });
    }, MIGRATIONS);
  });

  it('records the first confirmation and returns it', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');

      expect(await findConsent(db, channelId, KEY)).toBeNull();
      const first = await recordConsent(db, {
        channelId,
        contactKey: KEY,
        userId: ownerId,
      });

      expect(first.byUserId).toBe(ownerId);
      expect(first.at).toBeInstanceOf(Date);
      expect(await findConsent(db, channelId, KEY)).toEqual(first);
    }, MIGRATIONS);
  });

  it('does not carry a consent over to another channel with the same key', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const channelA = await seedChannel(client, workspaceId, 'whatsapp');
      const channelB = await seedChannel(client, workspaceId, 'whatsapp');

      await recordConsent(db, {
        channelId: channelA,
        contactKey: KEY,
        userId: ownerId,
      });

      expect(await findConsent(db, channelB, KEY)).toBeNull();
    }, MIGRATIONS);
  });

  it('the repository wraps both functions', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const repo = new WhatsAppContactConsentsRepository(db);

      const saved = await repo.record({
        channelId,
        contactKey: KEY,
        userId: ownerId,
      });

      expect(await repo.find(channelId, KEY)).toEqual(saved);
    }, MIGRATIONS);
  });

  it('keeps the consent when its user is deleted (SET NULL)', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const member = await seedMember(client, workspaceId, 'ADMIN');
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      await recordConsent(db, { channelId, contactKey: KEY, userId: member });

      await client.query(
        'DELETE FROM workspace_invitations WHERE user_id = $1',
        [member],
      );
      await client.query('DELETE FROM users WHERE id = $1', [member]);

      const found = await findConsent(db, channelId, KEY);
      expect(found).not.toBeNull();
      expect(found?.byUserId).toBeNull();
    }, MIGRATIONS);
  });

  it('deleting the channel removes its consents', async () => {
    await withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      await recordConsent(db, { channelId, contactKey: KEY, userId: ownerId });

      await client.query('DELETE FROM social_media_channels WHERE id = $1', [
        channelId,
      ]);

      const rows = await client.query(
        'SELECT 1 FROM whatsapp_contact_consents WHERE channel_id = $1',
        [channelId],
      );
      expect(rows.rowCount).toBe(0);
    }, MIGRATIONS);
  });
});
