import { HttpException } from '@nestjs/common';
import {
  describeInboxDb,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';
import {
  applyMerges,
  countContacts,
  findMatches,
  insertWithinCap,
  knownTags,
  lockContacts,
  tryLockContacts,
  type ContactInsert,
  type Tx,
} from './contacts.queries';
import { CONTACT_CAP } from './lib/contact-rules';

const MIGRATIONS = [
  '0113_whatsapp_contacts.sql',
  '0114_whatsapp_contact_consents.sql',
  '0116_contacts.sql',
  '0117_contact_suppressions.sql',
];

const row = (n: number, over: Partial<ContactInsert> = {}): ContactInsert => ({
  name: `Person ${n}`,
  phoneE164: `+9230000${String(n).padStart(5, '0')}`,
  email: null,
  tags: [],
  source: 'manual',
  createdByUserId: null,
  ...over,
});

/** Fills a workspace with `count` contacts in one statement. */
async function seedMany(
  client: { query: (q: string, v: unknown[]) => Promise<unknown> },
  workspaceId: string,
  count: number,
): Promise<void> {
  await client.query(
    `INSERT INTO contacts (workspace_id, name, phone_e164, source)
     SELECT $1, 'Seed ' || g, '+1555' || lpad(g::text, 8, '0'), 'manual'
       FROM generate_series(1, $2::int) g`,
    [workspaceId, count],
  );
}

async function thrownBy(fn: () => Promise<unknown>): Promise<HttpException> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof HttpException) return err;
    throw err;
  }
  throw new Error('expected the call to throw');
}

describeInboxDb('contacts.queries (real Postgres)', () => {
  it('lockContacts holds an advisory lock for the rest of the transaction', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      await lockContacts(db as unknown as Tx, workspaceId);
      const r = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_locks
          WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
      );
      expect(Number(r.rows[0].n)).toBeGreaterThanOrEqual(1);
    }, MIGRATIONS));

  it('tryLockContacts returns true when the lock is free', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      await expect(
        tryLockContacts(db as unknown as Tx, workspaceId),
      ).resolves.toBe(true);
    }, MIGRATIONS));

  it('insertWithinCap refuses a batch that would cross the cap and inserts nothing', () =>
    withInboxDb(async (db, client) => {
      const tx = db as unknown as Tx;
      const { workspaceId } = await seedWorkspace(client);
      await seedMany(client, workspaceId, CONTACT_CAP - 1);
      await lockContacts(tx, workspaceId);

      const err = await thrownBy(() =>
        insertWithinCap(tx, workspaceId, [row(1), row(2)]),
      );
      expect(err.getStatus()).toBe(422);
      const body = err.getResponse() as {
        code: string;
        details: { remaining: number };
      };
      expect(body.code).toBe('CONTACT_LIMIT');
      expect(body.details.remaining).toBe(1);
      expect(await countContacts(tx, workspaceId)).toBe(CONTACT_CAP - 1);
    }, MIGRATIONS));

  it('insertWithinCap fills exactly to the cap', () =>
    withInboxDb(async (db, client) => {
      const tx = db as unknown as Tx;
      const { workspaceId } = await seedWorkspace(client);
      await seedMany(client, workspaceId, CONTACT_CAP - 2);
      await lockContacts(tx, workspaceId);

      const out = await insertWithinCap(tx, workspaceId, [
        row(1, { email: 'one@x.co', tags: ['VIP', 'lead'] }),
        row(2),
      ]);
      expect(out).toHaveLength(2);
      expect(out[0]).toEqual({
        id: expect.any(String) as string,
        phoneE164: row(1).phoneE164,
        email: 'one@x.co',
      });
      expect(await countContacts(tx, workspaceId)).toBe(CONTACT_CAP);

      const stored = await client.query<{ tags: string[]; source: string }>(
        `SELECT tags, source FROM contacts WHERE email = 'one@x.co'`,
      );
      expect(stored.rows[0]).toEqual({
        tags: ['VIP', 'lead'],
        source: 'manual',
      });
    }, MIGRATIONS));

  it('insertWithinCap with no rows inserts nothing and does not throw', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      await expect(
        insertWithinCap(db as unknown as Tx, workspaceId, []),
      ).resolves.toEqual([]);
    }, MIGRATIONS));

  it('applyMerges cannot overwrite even if asked', () =>
    withInboxDb(async (db, client) => {
      const tx = db as unknown as Tx;
      const { workspaceId } = await seedWorkspace(client);
      const [a] = await insertWithinCap(tx, workspaceId, [
        row(1, { name: 'Ali', email: 'a@x.co' }),
      ]);
      // A second contact with no name and no email: merges may fill these.
      const [b] = await insertWithinCap(tx, workspaceId, [
        row(2, { name: null }),
      ]);

      await applyMerges(tx, workspaceId, [
        {
          id: a.id,
          name: 'Bob',
          phoneE164: '+923009999999',
          email: 'b@x.co',
          tags: ['new', 'tags'],
        },
        {
          id: b.id,
          name: 'Filled',
          phoneE164: '+923008888888',
          email: 'filled@x.co',
          tags: [],
        },
      ]);

      const r = await client.query<{
        id: string;
        name: string | null;
        phone_e164: string | null;
        email: string | null;
        tags: string[];
      }>(`SELECT id, name, phone_e164, email, tags FROM contacts`);
      const byId = new Map(r.rows.map((x) => [x.id, x]));
      expect(byId.get(a.id)).toMatchObject({
        name: 'Ali',
        phone_e164: row(1).phoneE164,
        email: 'a@x.co',
        tags: ['new', 'tags'],
      });
      // Only the empty email is filled; the existing name and phone stay.
      expect(byId.get(b.id)).toMatchObject({
        name: 'Filled',
        phone_e164: row(2).phoneE164,
        email: 'filled@x.co',
      });
    }, MIGRATIONS));

  it('applyMerges never touches another workspace', () =>
    withInboxDb(async (db, client) => {
      const tx = db as unknown as Tx;
      const one = await seedWorkspace(client);
      const two = await seedWorkspace(client);
      const [c] = await insertWithinCap(tx, one.workspaceId, [
        row(1, { name: null }),
      ]);
      await applyMerges(tx, two.workspaceId, [
        {
          id: c.id,
          name: 'Intruder',
          phoneE164: null,
          email: null,
          tags: ['x'],
        },
      ]);
      const r = await client.query<{ name: string | null; tags: string[] }>(
        `SELECT name, tags FROM contacts WHERE id = $1`,
        [c.id],
      );
      expect(r.rows[0]).toEqual({ name: null, tags: [] });
    }, MIGRATIONS));

  it('findMatches finds by phone and by lower(email)', () =>
    withInboxDb(async (db, client) => {
      const tx = db as unknown as Tx;
      const { workspaceId } = await seedWorkspace(client);
      const other = await seedWorkspace(client);
      await insertWithinCap(tx, workspaceId, [
        row(1, { name: 'ByPhone' }),
        row(2, { name: 'ByEmail', phoneE164: null, email: 'Mixed@X.co' }),
        row(3, { name: 'Neither' }),
      ]);
      await insertWithinCap(tx, other.workspaceId, [
        row(1, { name: 'Elsewhere' }),
      ]);

      const found = await findMatches(
        tx,
        workspaceId,
        [row(1).phoneE164 as string],
        ['mixed@x.co'],
      );
      expect(found.map((c) => c.name).sort()).toEqual(['ByEmail', 'ByPhone']);
      expect(found.find((c) => c.name === 'ByEmail')).toEqual({
        id: expect.any(String) as string,
        name: 'ByEmail',
        phoneE164: null,
        email: 'Mixed@X.co',
        tags: [],
      });
      await expect(findMatches(tx, workspaceId, [], [])).resolves.toEqual([]);
    }, MIGRATIONS));

  it('knownTags maps lower-case to the stored casing, earliest contact first', () =>
    withInboxDb(async (db, client) => {
      const tx = db as unknown as Tx;
      const { workspaceId } = await seedWorkspace(client);
      await insertWithinCap(tx, workspaceId, [
        row(1, { tags: ['VIP', 'lead'] }),
        row(2, { tags: ['Lead', 'Spring Sale'] }),
      ]);
      // now() is fixed inside the harness transaction, so date them apart:
      // the contact holding 'Lead' is the older one.
      await client.query(
        `UPDATE contacts SET created_at = '2020-01-01' WHERE name = 'Person 2'`,
      );
      await client.query(
        `UPDATE contacts SET created_at = '2021-01-01' WHERE name = 'Person 1'`,
      );
      const map = await knownTags(tx, workspaceId);
      expect(map.get('vip')).toBe('VIP');
      expect(map.get('spring sale')).toBe('Spring Sale');
      expect(map.get('lead')).toBe('Lead');
      expect(map.size).toBe(3);

      // Reverse the ages: now 'lead' is the older casing.
      await client.query(
        `UPDATE contacts SET created_at = '2019-01-01' WHERE name = 'Person 1'`,
      );
      expect((await knownTags(tx, workspaceId)).get('lead')).toBe('lead');
    }, MIGRATIONS));
});
