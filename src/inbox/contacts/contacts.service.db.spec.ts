import {
  HttpException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { DbType } from '../../drizzle/db';
import {
  describeInboxDb,
  seedChannel,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';
import { ContactsService } from './contacts.service';
import { KnownPeopleSyncService } from './known-people-sync.service';
import { CONTACT_CAP } from './lib/contact-rules';

const MIGRATIONS = [
  '0113_whatsapp_contacts.sql',
  '0114_whatsapp_contact_consents.sql',
  '0116_contacts.sql',
  '0117_contact_suppressions.sql',
];

const PHONE = '+923001234567';
const OTHER_PHONE = '+923009876543';

async function thrownBy(fn: () => Promise<unknown>): Promise<HttpException> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof HttpException) return err;
    throw err;
  }
  throw new Error('expected the call to throw');
}

interface ErrBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}
const bodyOf = (e: HttpException) => e.getResponse() as ErrBody;

async function tagsOf(client: PoolClient, id: string): Promise<string[]> {
  const r = await client.query<{ tags: string[] }>(
    `SELECT tags FROM contacts WHERE id = $1`,
    [id],
  );
  return r.rows[0].tags;
}

async function seedWith(
  client: PoolClient,
  workspaceId: string,
  name: string,
  phone: string,
  tags: string[],
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO contacts (workspace_id, name, phone_e164, tags, source)
     VALUES ($1, $2, $3, $4, 'manual') RETURNING id`,
    [workspaceId, name, phone, tags],
  );
  return r.rows[0].id;
}

// The shape of seedChat in whatsapp-new-message.service.db.spec.ts.
async function seedChat(
  client: PoolClient,
  p: { workspaceId: string; channelId: number; key: string },
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO inbox_conversations
       (workspace_id, channel_id, platform, kind, thread_key, participant_name,
        archived_at, last_message_at)
     VALUES ($1, $2, 'whatsapp', 'dm', $3, 'Pablo', NULL, now()) RETURNING id`,
    [p.workspaceId, p.channelId, `${p.channelId}:106:${p.key}`],
  );
  return r.rows[0].id;
}

async function phonesOf(
  client: PoolClient,
  workspaceId: string,
): Promise<Array<string | null>> {
  const r = await client.query<{ phone_e164: string | null }>(
    `SELECT phone_e164 FROM contacts WHERE workspace_id = $1
      ORDER BY phone_e164 NULLS LAST`,
    [workspaceId],
  );
  return r.rows.map((x) => x.phone_e164);
}

async function suppressedOf(
  client: PoolClient,
  workspaceId: string,
): Promise<string[]> {
  const r = await client.query<{ phone_e164: string }>(
    `SELECT phone_e164 FROM contact_suppressions WHERE workspace_id = $1
      ORDER BY phone_e164`,
    [workspaceId],
  );
  return r.rows.map((x) => x.phone_e164);
}

/** The contact the mirror made for this phone. */
async function idOf(
  client: PoolClient,
  workspaceId: string,
  phone: string,
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `SELECT id FROM contacts WHERE workspace_id = $1 AND phone_e164 = $2`,
    [workspaceId, phone],
  );
  return r.rows[0].id;
}

describeInboxDb('ContactsService writes (real Postgres)', () => {
  it('create saves E.164, canonical tags and source manual', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      await seedWith(client, workspaceId, 'Seed', OTHER_PHONE, ['VIP']);
      const svc = new ContactsService(db);

      const dto = await svc.create(workspaceId, ownerId, {
        name: '  Ali Khan ',
        phone: '0300 1234567',
        email: 'ali@example.com',
        tags: ['vip', 'New'],
        defaultCountry: 'PK',
      });
      expect(dto).toEqual({
        id: expect.any(String) as string,
        name: 'Ali Khan',
        phone: PHONE,
        email: 'ali@example.com',
        tags: ['VIP', 'New'],
        source: 'manual',
        createdAt: expect.any(String) as string,
        updatedAt: expect.any(String) as string,
      });

      const viaNewMessage = await svc.create(workspaceId, ownerId, {
        phone: '+14155550123',
        source: 'new_message',
      });
      expect(viaNewMessage.source).toBe('new_message');
      const stored = await client.query<{ created_by_user_id: string }>(
        `SELECT created_by_user_id FROM contacts WHERE id = $1`,
        [dto.id],
      );
      expect(stored.rows[0].created_by_user_id).toBe(ownerId);
    }, MIGRATIONS));

  it('create of an existing phone or email is 409 CONTACT_EXISTS, with the contact in details and no PII in the message', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const svc = new ContactsService(db);
      const first = await svc.create(workspaceId, ownerId, {
        name: 'Ali Khan',
        phone: PHONE,
        email: 'Ali@Example.com',
      });

      const byPhone = await thrownBy(() =>
        svc.create(workspaceId, ownerId, { phone: PHONE, name: 'Other' }),
      );
      expect(byPhone.getStatus()).toBe(409);
      expect(bodyOf(byPhone).code).toBe('CONTACT_EXISTS');
      expect(bodyOf(byPhone).details).toEqual({
        contactId: first.id,
        name: 'Ali Khan',
        phone: PHONE,
        email: 'Ali@Example.com',
      });
      expect(byPhone.message).toBe('Already in your contacts.');
      expect(byPhone.message).not.toContain('923001234567');
      expect(byPhone.message).not.toContain('Ali');

      const byEmail = await thrownBy(() =>
        svc.create(workspaceId, ownerId, { email: 'ALI@example.COM' }),
      );
      expect(byEmail.getStatus()).toBe(409);
      expect(bodyOf(byEmail).details).toEqual({
        contactId: first.id,
        name: 'Ali Khan',
        phone: PHONE,
        email: 'Ali@Example.com',
      });
      expect(byEmail.message).toBe('Already in your contacts.');
      expect(byEmail.message.toLowerCase()).not.toContain('ali@');
    }, MIGRATIONS));

  it('create with nothing usable is a 422 with the issue and saves nothing', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const err = await thrownBy(() =>
        new ContactsService(db).create(workspaceId, ownerId, { name: 'X' }),
      );
      expect(err.getStatus()).toBe(422);
      expect(bodyOf(err).code).toBe('VALIDATION_FAILED');
      const n = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM contacts`,
      );
      expect(Number(n.rows[0].n)).toBe(0);
    }, MIGRATIONS));

  it('create at the cap is 422 CONTACT_LIMIT', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      await client.query(
        `INSERT INTO contacts (workspace_id, name, phone_e164, source)
         SELECT $1, 'Seed ' || g, '+1555' || lpad(g::text, 8, '0'), 'manual'
           FROM generate_series(1, $2::int) g`,
        [workspaceId, CONTACT_CAP],
      );
      const err = await thrownBy(() =>
        new ContactsService(db).create(workspaceId, ownerId, { phone: PHONE }),
      );
      expect(err.getStatus()).toBe(422);
      expect(bodyOf(err).code).toBe('CONTACT_LIMIT');
      expect(bodyOf(err).details).toEqual({ remaining: 0 });
    }, MIGRATIONS));

  it('update may clear a field but not both', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const svc = new ContactsService(db);
      const both = await svc.create(workspaceId, ownerId, {
        name: 'Ali',
        phone: PHONE,
        email: 'ali@example.com',
        tags: ['VIP'],
      });

      const cleared = await svc.update(workspaceId, both.id, { phone: null });
      expect(cleared).toMatchObject({
        phone: null,
        email: 'ali@example.com',
        name: 'Ali',
        tags: ['VIP'],
      });

      const phoneOnly = await svc.create(workspaceId, ownerId, {
        phone: OTHER_PHONE,
      });
      const err = await thrownBy(() =>
        svc.update(workspaceId, phoneOnly.id, { phone: null }),
      );
      expect(err.getStatus()).toBe(422);
      expect(bodyOf(err).code).toBe('VALIDATION_FAILED');
      expect(
        (bodyOf(err).details as { issues: Array<{ rule: string }> }).issues[0]
          .rule,
      ).toBe('contact.required');
      const stored = await client.query<{ phone_e164: string }>(
        `SELECT phone_e164 FROM contacts WHERE id = $1`,
        [phoneOnly.id],
      );
      expect(stored.rows[0].phone_e164).toBe(OTHER_PHONE);
    }, MIGRATIONS));

  it('update changes only the given fields and keeps the stored tag casing', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const svc = new ContactsService(db);
      const a = await svc.create(workspaceId, ownerId, {
        name: 'Ali',
        phone: PHONE,
        tags: ['VIP'],
      });

      const renamed = await svc.update(workspaceId, a.id, { name: 'Ali K' });
      expect(renamed).toMatchObject({
        name: 'Ali K',
        phone: PHONE,
        tags: ['VIP'],
      });

      const retagged = await svc.update(workspaceId, a.id, {
        tags: ['vip', 'Fresh'],
      });
      expect(retagged.tags).toEqual(['VIP', 'Fresh']);

      const moved = await svc.update(workspaceId, a.id, {
        phone: '0300 9876543',
        defaultCountry: 'PK',
      });
      expect(moved.phone).toBe(OTHER_PHONE);
      expect(new Date(moved.updatedAt).getTime()).toBeGreaterThanOrEqual(
        new Date(a.updatedAt).getTime(),
      );
    }, MIGRATIONS));

  it("update to another contact's phone is 409 CONTACT_EXISTS, but its own phone is fine", () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const svc = new ContactsService(db);
      const a = await svc.create(workspaceId, ownerId, {
        name: 'A',
        phone: PHONE,
      });
      const b = await svc.create(workspaceId, ownerId, {
        name: 'B',
        phone: OTHER_PHONE,
      });

      const err = await thrownBy(() =>
        svc.update(workspaceId, b.id, { phone: PHONE }),
      );
      expect(err.getStatus()).toBe(409);
      expect(bodyOf(err).code).toBe('CONTACT_EXISTS');
      expect(bodyOf(err).details).toMatchObject({
        contactId: a.id,
        name: 'A',
        phone: PHONE,
      });
      expect(err.message).toBe('Already in your contacts.');

      await expect(
        svc.update(workspaceId, b.id, { phone: OTHER_PHONE, name: 'B2' }),
      ).resolves.toMatchObject({ name: 'B2', phone: OTHER_PHONE });
    }, MIGRATIONS));

  it("update of another workspace's contact is 404 CONTACT_NOT_FOUND", () =>
    withInboxDb(async (db, client) => {
      const one = await seedWorkspace(client);
      const two = await seedWorkspace(client);
      const svc = new ContactsService(db);
      const a = await svc.create(one.workspaceId, one.ownerId, {
        name: 'A',
        phone: PHONE,
      });

      const err = await thrownBy(() =>
        svc.update(two.workspaceId, a.id, { name: 'Intruder' }),
      );
      expect(err.getStatus()).toBe(404);
      expect(bodyOf(err).code).toBe('CONTACT_NOT_FOUND');
      expect(bodyOf(err).message).toBe('This contact no longer exists.');
      const gone = await thrownBy(() => svc.remove(two.workspaceId, a.id));
      expect(gone.getStatus()).toBe(404);
      const stored = await client.query<{ name: string }>(
        `SELECT name FROM contacts WHERE id = $1`,
        [a.id],
      );
      expect(stored.rows[0].name).toBe('A');
    }, MIGRATIONS));

  it('remove keeps conversations and consents (D15)', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const svc = new ContactsService(db);
      const a = await svc.create(workspaceId, ownerId, {
        name: 'A',
        phone: PHONE,
      });
      await client.query(
        `INSERT INTO whatsapp_contact_consents (channel_id, contact_key)
         VALUES ($1, '923001234567')`,
        [channelId],
      );
      await seedChat(client, { workspaceId, channelId, key: '923001234567' });

      await svc.remove(workspaceId, a.id);

      const left = await client.query<{ c: string; k: string; n: string }>(
        `SELECT (SELECT count(*) FROM inbox_conversations) AS c,
                (SELECT count(*) FROM whatsapp_contact_consents) AS k,
                (SELECT count(*) FROM contacts) AS n`,
      );
      expect(left.rows[0]).toEqual({ c: '1', k: '1', n: '0' });
    }, MIGRATIONS));

  it("bulkDelete deletes only this workspace's ids", () =>
    withInboxDb(async (db, client) => {
      const one = await seedWorkspace(client);
      const two = await seedWorkspace(client);
      const mine1 = await seedWith(client, one.workspaceId, 'M1', PHONE, []);
      const mine2 = await seedWith(
        client,
        one.workspaceId,
        'M2',
        OTHER_PHONE,
        [],
      );
      const kept = await seedWith(
        client,
        one.workspaceId,
        'K',
        '+14155550123',
        [],
      );
      const theirs = await seedWith(client, two.workspaceId, 'T', PHONE, []);
      const svc = new ContactsService(db);

      const res = await svc.bulkDelete(one.workspaceId, [
        mine1,
        mine2,
        theirs,
        '00000000-0000-4000-8000-000000000000',
      ]);
      expect(res).toEqual({ deleted: 2 });
      const left = await client.query<{ id: string }>(
        `SELECT id FROM contacts ORDER BY name`,
      );
      expect(left.rows.map((r) => r.id).sort()).toEqual([kept, theirs].sort());
      await expect(svc.bulkDelete(one.workspaceId, [])).resolves.toEqual({
        deleted: 0,
      });
    }, MIGRATIONS));

  describe('a mirrored contact deleted or edited away stays away (FR-I1)', () => {
    it('remove: the forced sync does not bring it back', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const channelId = await seedChannel(client, workspaceId, 'whatsapp');
        await seedChat(client, { workspaceId, channelId, key: PHONE.slice(1) });
        const sync = new KnownPeopleSyncService(db);
        const svc = new ContactsService(db);
        expect(await sync.syncNow(workspaceId)).toBe(1);

        await svc.remove(workspaceId, await idOf(client, workspaceId, PHONE));
        expect(await suppressedOf(client, workspaceId)).toEqual([PHONE]);
        expect(await sync.syncNow(workspaceId)).toBe(0);
        expect(await phonesOf(client, workspaceId)).toEqual([]);
        // The chat itself stays (D15).
        const chats = await client.query(
          `SELECT 1 FROM inbox_conversations WHERE workspace_id = $1`,
          [workspaceId],
        );
        expect(chats.rowCount).toBe(1);
      }, MIGRATIONS));

    it('bulkDelete: the forced sync brings back none of them', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const channelId = await seedChannel(client, workspaceId, 'whatsapp');
        await seedChat(client, { workspaceId, channelId, key: PHONE.slice(1) });
        await seedChat(client, {
          workspaceId,
          channelId,
          key: OTHER_PHONE.slice(1),
        });
        const sync = new KnownPeopleSyncService(db);
        const svc = new ContactsService(db);
        expect(await sync.syncNow(workspaceId)).toBe(2);
        // A contact without a phone is deleted too and suppresses nothing.
        const mailOnly = await svc.create(workspaceId, ownerId, {
          email: 'm@example.test',
        });

        const res = await svc.bulkDelete(workspaceId, [
          await idOf(client, workspaceId, PHONE),
          await idOf(client, workspaceId, OTHER_PHONE),
          mailOnly.id,
        ]);
        expect(res).toEqual({ deleted: 3 });
        expect(await suppressedOf(client, workspaceId)).toEqual(
          [PHONE, OTHER_PHONE].sort(),
        );
        expect(await sync.syncNow(workspaceId)).toBe(0);
        expect(await phonesOf(client, workspaceId)).toEqual([]);
      }, MIGRATIONS));

    it('update: a changed or cleared phone does not come back as a new contact', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const channelId = await seedChannel(client, workspaceId, 'whatsapp');
        await seedChat(client, { workspaceId, channelId, key: PHONE.slice(1) });
        await seedChat(client, {
          workspaceId,
          channelId,
          key: OTHER_PHONE.slice(1),
        });
        const sync = new KnownPeopleSyncService(db);
        const svc = new ContactsService(db);
        expect(await sync.syncNow(workspaceId)).toBe(2);

        await svc.update(workspaceId, await idOf(client, workspaceId, PHONE), {
          phone: '+14155550123',
        });
        await svc.update(
          workspaceId,
          await idOf(client, workspaceId, OTHER_PHONE),
          { phone: null, email: 'o@example.test' },
        );
        expect(await suppressedOf(client, workspaceId)).toEqual(
          [PHONE, OTHER_PHONE].sort(),
        );
        expect(await sync.syncNow(workspaceId)).toBe(0);
        expect(await phonesOf(client, workspaceId)).toEqual([
          '+14155550123',
          null,
        ]);
      }, MIGRATIONS));

    it('an update that keeps the phone suppresses nothing', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const id = await seedWith(client, workspaceId, 'A', PHONE, []);
        const svc = new ContactsService(db);
        await svc.update(workspaceId, id, { name: 'B' });
        await svc.update(workspaceId, id, { phone: PHONE });
        expect(await suppressedOf(client, workspaceId)).toEqual([]);
      }, MIGRATIONS));

    it('a manual create of a suppressed phone succeeds and lifts the suppression', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const channelId = await seedChannel(client, workspaceId, 'whatsapp');
        await seedChat(client, { workspaceId, channelId, key: PHONE.slice(1) });
        const sync = new KnownPeopleSyncService(db);
        const svc = new ContactsService(db);
        await sync.syncNow(workspaceId);
        await svc.remove(workspaceId, await idOf(client, workspaceId, PHONE));
        await client.query(
          `INSERT INTO contact_suppressions (workspace_id, phone_e164)
           VALUES ($1, $2)`,
          [workspaceId, OTHER_PHONE],
        );

        const dto = await svc.create(workspaceId, ownerId, {
          name: 'Again',
          phone: PHONE,
        });
        expect(dto.phone).toBe(PHONE);
        // Only the number added again is lifted.
        expect(await suppressedOf(client, workspaceId)).toEqual([OTHER_PHONE]);

        // Deleted once more, it is suppressed once more.
        await svc.remove(workspaceId, dto.id);
        expect(await suppressedOf(client, workspaceId)).toEqual(
          [PHONE, OTHER_PHONE].sort(),
        );
      }, MIGRATIONS));

    it('an update to a suppressed phone lifts its suppression', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const id = await seedWith(client, workspaceId, 'A', PHONE, []);
        await client.query(
          `INSERT INTO contact_suppressions (workspace_id, phone_e164)
           VALUES ($1, $2)`,
          [workspaceId, OTHER_PHONE],
        );
        const svc = new ContactsService(db);
        await svc.update(workspaceId, id, { phone: OTHER_PHONE });
        expect(await suppressedOf(client, workspaceId)).toEqual([PHONE]);
      }, MIGRATIONS));

    it('a delete in one workspace does not suppress the number in another', () =>
      withInboxDb(async (db, client) => {
        const one = await seedWorkspace(client);
        const two = await seedWorkspace(client);
        const a = await seedWith(client, one.workspaceId, 'A', PHONE, []);
        const svc = new ContactsService(db);
        await svc.remove(one.workspaceId, a);
        expect(await suppressedOf(client, one.workspaceId)).toEqual([PHONE]);
        expect(await suppressedOf(client, two.workspaceId)).toEqual([]);
      }, MIGRATIONS));
  });

  it('bulkTags add uses the stored casing and skips contacts that already have it or have 20 tags', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const other = await seedWorkspace(client);
      const has = await seedWith(client, workspaceId, 'Has', PHONE, ['VIP']);
      const full = await seedWith(
        client,
        workspaceId,
        'Full',
        OTHER_PHONE,
        Array.from({ length: 20 }, (_, i) => `t${i}`),
      );
      const free = await seedWith(client, workspaceId, 'Free', '+14155550123', [
        'x',
      ]);
      const foreign = await seedWith(client, other.workspaceId, 'F', PHONE, []);
      const svc = new ContactsService(db);

      const res = await svc.bulkTags(
        workspaceId,
        [has, full, free, foreign],
        'vip',
        'add',
      );
      expect(res).toEqual({ updated: 1, skipped: 2 });
      expect(await tagsOf(client, free)).toEqual(['x', 'VIP']);
      expect(await tagsOf(client, has)).toEqual(['VIP']);
      expect(await tagsOf(client, full)).toHaveLength(20);
      expect(await tagsOf(client, foreign)).toEqual([]);
    }, MIGRATIONS));

  it('bulkTags remove matches case-insensitively', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const a = await seedWith(client, workspaceId, 'A', PHONE, [
        'keep',
        'VIP',
        'Last',
      ]);
      const b = await seedWith(client, workspaceId, 'B', OTHER_PHONE, ['vip']);
      const c = await seedWith(client, workspaceId, 'C', '+14155550123', [
        'other',
      ]);
      const svc = new ContactsService(db);

      const res = await svc.bulkTags(workspaceId, [a, b, c], 'Vip', 'remove');
      expect(res).toEqual({ updated: 2, skipped: 1 });
      expect(await tagsOf(client, a)).toEqual(['keep', 'Last']);
      expect(await tagsOf(client, b)).toEqual([]);
      expect(await tagsOf(client, c)).toEqual(['other']);
    }, MIGRATIONS));
});

describe('ContactsService database failure', () => {
  it('is a plain 500 without its parameters', async () => {
    const logged: string[] = [];
    jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((msg: unknown) => void logged.push(String(msg)));
    const db = {
      transaction: jest
        .fn()
        .mockRejectedValue(
          new Error('insert … params: Ali, +923001234567, ali@example.com …'),
        ),
    } as unknown as DbType;
    const svc = new ContactsService(db);

    const err: unknown = await svc
      .create('11111111-1111-4111-8111-111111111111', 'u1', {
        name: 'Ali',
        phone: '+923001234567',
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InternalServerErrorException);
    expect((err as Error).message).not.toContain('923001234567');
    expect((err as Error).message).not.toContain('Ali');
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain('923001234567');
    expect(logged[0]).not.toContain('ali@example.com');
    jest.restoreAllMocks();
  });
});
