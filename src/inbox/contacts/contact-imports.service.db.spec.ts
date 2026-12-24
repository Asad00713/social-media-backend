import { HttpException, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { ChannelService } from '../../channels/services/channel.service';
import { findConsent } from '../repositories/whatsapp-contact-consents.repository';
import {
  describeInboxDb,
  seedChannel,
  seedMember,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';
import { ContactImportsService } from './contact-imports.service';
import { CONTACT_CAP, IMPORT_ROWS_MAX } from './lib/contact-rules';

const MIGRATIONS = [
  '0113_whatsapp_contacts.sql',
  '0114_whatsapp_contact_consents.sql',
  '0116_contacts.sql',
  '0117_contact_suppressions.sql',
  '0120_whatsapp_campaigns.sql',
];

const asType = <T>(impl: object): T => impl as unknown as T;

const PHONE_A = '+923001234567';
const PHONE_B = '+923009876543';
const PHONE_C = '+14155550123';
const PHONE_D = '+14155550124';
const digits = (p: string) => p.slice(1);

type Db = Parameters<Parameters<typeof withInboxDb>[0]>[0];

/** The service over the real DB; the channel lookup reads the real channels table. */
function build(db: Db, client: PoolClient) {
  const getWorkspaceChannels = jest.fn(
    async (workspaceId: string, f: { platform: string }) => {
      const r = await client.query<{ id: string }>(
        `SELECT id FROM social_media_channels WHERE workspace_id = $1 AND platform = $2`,
        [workspaceId, f.platform],
      );
      return r.rows.map((c) => ({ id: Number(c.id) }));
    },
  );
  const svc = new ContactImportsService(
    db,
    asType<ChannelService>({ getWorkspaceChannels }),
  );
  return { svc, getWorkspaceChannels };
}

async function thrownBy(fn: () => Promise<unknown>): Promise<Error> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof Error) return err;
    throw err;
  }
  throw new Error('expected the call to throw');
}
const bodyOf = (e: Error) =>
  (e as HttpException).getResponse() as { code: string; details?: object };

async function seedContact(
  client: PoolClient,
  workspaceId: string,
  c: {
    name?: string | null;
    phone?: string | null;
    email?: string | null;
    tags?: string[];
  },
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO contacts (workspace_id, name, phone_e164, email, tags, source)
     VALUES ($1, $2, $3, $4, $5, 'manual') RETURNING id`,
    [
      workspaceId,
      c.name ?? null,
      c.phone ?? null,
      c.email ?? null,
      c.tags ?? [],
    ],
  );
  return r.rows[0].id;
}

async function contactBy(
  client: PoolClient,
  workspaceId: string,
  phone: string,
) {
  const r = await client.query<{
    name: string | null;
    phone_e164: string | null;
    email: string | null;
    tags: string[];
    source: string;
  }>(
    `SELECT name, phone_e164, email, tags, source FROM contacts
      WHERE workspace_id = $1 AND phone_e164 = $2`,
    [workspaceId, phone],
  );
  return r.rows[0];
}

async function countOf(client: PoolClient, table: string): Promise<number> {
  const r = await client.query<{ n: string }>(
    `SELECT count(*) AS n FROM ${table}`,
  );
  return Number(r.rows[0].n);
}

const consents = async (client: PoolClient) =>
  (
    await client.query<{
      channel_id: string;
      contact_key: string;
      consented_by_user_id: string | null;
      consented_at: Date;
      source: string;
      import_id: string | null;
    }>(
      `SELECT channel_id, contact_key, consented_by_user_id, consented_at, source, import_id
         FROM whatsapp_contact_consents ORDER BY channel_id, contact_key`,
    )
  ).rows;

async function importRow(client: PoolClient, id: string) {
  const r = await client.query<{
    total: number;
    created: number;
    updated: number;
    unchanged: number;
    invalid: number;
    status: string;
    opt_in_channel_id: number | null;
    opt_in_attested_at: Date | null;
    format: string;
    is_google: boolean;
  }>(`SELECT * FROM contact_imports WHERE id = $1`, [id]);
  return r.rows[0];
}

const plain = {
  fileName: 'people.csv',
  format: 'csv' as const,
  isGoogle: false,
};

describeInboxDb('ContactImportsService (real Postgres)', () => {
  it('create stores the attestation time only with a channel of this workspace', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const other = await seedWorkspace(client);
      const wa = await seedChannel(client, workspaceId, 'whatsapp');
      const otherWa = await seedChannel(client, other.workspaceId, 'whatsapp');
      const ig = await seedChannel(client, workspaceId, 'instagram');
      await seedContact(client, workspaceId, { phone: PHONE_A });
      await seedContact(client, workspaceId, { phone: PHONE_B });
      const { svc } = build(db, client);

      const plainImport = await svc.create(workspaceId, ownerId, plain);
      expect(plainImport.remaining).toBe(CONTACT_CAP - 2);
      const noOptIn = await importRow(client, plainImport.id);
      expect(noOptIn.opt_in_channel_id).toBeNull();
      expect(noOptIn.opt_in_attested_at).toBeNull();

      const attested = await svc.create(workspaceId, ownerId, {
        ...plain,
        optIn: { channelId: wa, attested: true },
      });
      const stored = await importRow(client, attested.id);
      expect(Number(stored.opt_in_channel_id)).toBe(wa);
      expect(stored.opt_in_attested_at).toBeInstanceOf(Date);

      const before = await countOf(client, 'contact_imports');
      for (const channelId of [otherWa, ig, 999_999]) {
        const err = await thrownBy(() =>
          svc.create(workspaceId, ownerId, {
            ...plain,
            optIn: { channelId, attested: true },
          }),
        );
        expect(err).toBeInstanceOf(NotFoundException);
        expect(err.message).toBe('Channel not found in workspace');
      }
      expect(await countOf(client, 'contact_imports')).toBe(before);
    }, MIGRATIONS));

  it('addRows counts created / updated / unchanged / invalid, with the batch index of each invalid row', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      await seedContact(client, workspaceId, { name: 'Ali', phone: PHONE_A });
      await seedContact(client, workspaceId, {
        name: 'Bob',
        phone: PHONE_B,
        email: 'b@x.co',
      });
      const { svc } = build(db, client);
      const imp = await svc.create(workspaceId, ownerId, plain);

      const first = await svc.addRows(workspaceId, ownerId, imp.id, {
        rows: [
          { phone: PHONE_C, name: 'New' },
          { phone: PHONE_A, email: 'a@x.co' },
          { phone: PHONE_B, name: 'Bob', email: 'b@x.co' },
          { name: 'x' },
        ],
      });
      expect(first).toEqual({
        created: 1,
        updated: 1,
        unchanged: 1,
        invalid: [{ index: 3, reason: 'no_phone_or_email' }],
        optInRecorded: 0,
      });

      const second = await svc.addRows(workspaceId, ownerId, imp.id, {
        rows: [{ email: 'not an email' }, { phone: PHONE_D }],
      });
      expect(second).toMatchObject({ created: 1, updated: 0, unchanged: 0 });
      expect(second.invalid).toEqual([{ index: 0, reason: 'email_invalid' }]);

      expect(await importRow(client, imp.id)).toMatchObject({
        total: 6,
        created: 2,
        updated: 1,
        unchanged: 1,
        invalid: 2,
        status: 'open',
      });
      expect(await contactBy(client, workspaceId, PHONE_A)).toMatchObject({
        name: 'Ali',
        email: 'a@x.co',
      });
    }, MIGRATIONS));

  it('remembers the contacts of a file, by phone first and then by email', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const other = await seedWorkspace(client);
      await seedContact(client, other.workspaceId, { phone: PHONE_A });
      const a = await seedContact(client, workspaceId, { phone: PHONE_A });
      const b = await seedContact(client, workspaceId, { email: 'B@x.co' });
      const { svc } = build(db, client);
      const imp = await svc.create(workspaceId, ownerId, plain);
      const add = (rows: { phone?: string; email?: string }[]) =>
        svc.addRows(workspaceId, ownerId, imp.id, { rows });
      const members = async () =>
        (
          await client.query<{ contact_id: string }>(
            `SELECT contact_id FROM contact_import_members WHERE import_id = $1`,
            [imp.id],
          )
        ).rows.map((r) => r.contact_id);

      // The phone is A's and the email is B's: the row is A, not B.
      await add([{ phone: PHONE_A, email: 'b@x.co' }]);
      expect(await members()).toEqual([a]);

      await add([{ email: 'b@X.co' }, { phone: PHONE_C }, { phone: PHONE_C }]);
      const c = await client.query<{ id: string }>(
        `SELECT id FROM contacts WHERE workspace_id = $1 AND phone_e164 = $2`,
        [workspaceId, PHONE_C],
      );
      expect((await members()).sort()).toEqual([a, b, c.rows[0].id].sort());
    }, MIGRATIONS));

  it('source follows the import', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const { svc } = build(db, client);
      const run = async (
        i: Parameters<typeof svc.create>[2],
        phone: string,
      ) => {
        const imp = await svc.create(workspaceId, ownerId, i);
        await svc.addRows(workspaceId, ownerId, imp.id, { rows: [{ phone }] });
      };
      await run({ ...plain, isGoogle: true }, PHONE_A);
      await run(
        { fileName: 'a.vcf', format: 'vcard', isGoogle: false },
        PHONE_B,
      );
      await run(plain, PHONE_C);
      expect((await contactBy(client, workspaceId, PHONE_A)).source).toBe(
        'google_csv',
      );
      expect((await contactBy(client, workspaceId, PHONE_B)).source).toBe(
        'vcard',
      );
      expect((await contactBy(client, workspaceId, PHONE_C)).source).toBe(
        'csv',
      );
    }, MIGRATIONS));

  it('D8 across the import: an existing name, email and tag are kept; new tags are added', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      await seedContact(client, workspaceId, {
        name: 'Ali',
        email: 'a@x.co',
        phone: PHONE_A,
        tags: ['VIP'],
      });
      const { svc } = build(db, client);
      const imp = await svc.create(workspaceId, ownerId, plain);
      const res = await svc.addRows(workspaceId, ownerId, imp.id, {
        rows: [
          { name: 'Bob', phone: PHONE_A, email: 'b@x.co', tags: ['lead'] },
        ],
      });
      expect(res).toMatchObject({ created: 0, updated: 1 });
      expect(await contactBy(client, workspaceId, PHONE_A)).toMatchObject({
        name: 'Ali',
        email: 'a@x.co',
        tags: ['VIP', 'lead'],
      });
    }, MIGRATIONS));

  describe('suppressions (a number deleted on purpose)', () => {
    const suppress = (client: PoolClient, workspaceId: string, phone: string) =>
      client.query(
        `INSERT INTO contact_suppressions (workspace_id, phone_e164)
         VALUES ($1, $2)`,
        [workspaceId, phone],
      );
    const suppressed = async (client: PoolClient, workspaceId: string) =>
      (
        await client.query<{ phone_e164: string }>(
          `SELECT phone_e164 FROM contact_suppressions
            WHERE workspace_id = $1 ORDER BY phone_e164`,
          [workspaceId],
        )
      ).rows.map((r) => r.phone_e164);

    it('an import row for a suppressed phone creates the contact and lifts the suppression', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        await suppress(client, workspaceId, PHONE_A);
        await suppress(client, workspaceId, PHONE_D);
        const { svc } = build(db, client);
        const imp = await svc.create(workspaceId, ownerId, plain);

        const res = await svc.addRows(workspaceId, ownerId, imp.id, {
          rows: [{ phone: PHONE_A, name: 'Back' }],
        });
        expect(res).toMatchObject({ created: 1 });
        expect(await contactBy(client, workspaceId, PHONE_A)).toMatchObject({
          name: 'Back',
        });
        // Only the imported number is lifted.
        expect(await suppressed(client, workspaceId)).toEqual([PHONE_D]);
      }, MIGRATIONS));

    it('a row merging a suppressed phone into an existing contact lifts it; a phone not kept stays suppressed', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        await seedContact(client, workspaceId, { email: 'a@x.co' });
        await seedContact(client, workspaceId, {
          email: 'b@x.co',
          phone: PHONE_C,
        });
        await suppress(client, workspaceId, PHONE_A);
        await suppress(client, workspaceId, PHONE_B);
        const { svc } = build(db, client);
        const imp = await svc.create(workspaceId, ownerId, plain);

        await svc.addRows(workspaceId, ownerId, imp.id, {
          rows: [
            // Fills the empty phone of the a@x.co contact.
            { email: 'a@x.co', phone: PHONE_A },
            // That contact keeps PHONE_C: PHONE_B is not saved anywhere.
            { email: 'b@x.co', phone: PHONE_B },
          ],
        });
        expect(await contactBy(client, workspaceId, PHONE_A)).toMatchObject({
          email: 'a@x.co',
        });
        expect(await contactBy(client, workspaceId, PHONE_B)).toBeUndefined();
        expect(await suppressed(client, workspaceId)).toEqual([PHONE_B]);
      }, MIGRATIONS));
  });

  describe('opt-in', () => {
    const rows = [
      { phone: PHONE_A, optedIn: true },
      { phone: PHONE_B, optedIn: false },
      { email: 'mail@x.co', optedIn: true },
      { phone: PHONE_C, name: 'No flag' },
    ];

    it('optedIn rows record nothing without optIn on the import', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        await seedChannel(client, workspaceId, 'whatsapp');
        const { svc } = build(db, client);
        const imp = await svc.create(workspaceId, ownerId, plain);
        const res = await svc.addRows(workspaceId, ownerId, imp.id, { rows });
        expect(res.created).toBe(4);
        expect(res.optInRecorded).toBe(0);
        expect(await consents(client)).toEqual([]);
      }, MIGRATIONS));

    it('an attested import records consent for its channel only', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const chA = await seedChannel(client, workspaceId, 'whatsapp');
        const chB = await seedChannel(client, workspaceId, 'whatsapp');
        const { svc } = build(db, client);
        const imp = await svc.create(workspaceId, ownerId, {
          ...plain,
          optIn: { channelId: chA, attested: true },
        });
        const res = await svc.addRows(workspaceId, ownerId, imp.id, { rows });
        expect(res.optInRecorded).toBe(1);

        const stored = await consents(client);
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({
          contact_key: digits(PHONE_A),
          consented_by_user_id: ownerId,
          source: 'import',
          import_id: imp.id,
        });
        expect(Number(stored[0].channel_id)).toBe(chA);
        expect(await findConsent(db, chA, digits(PHONE_A))).not.toBeNull();
        // Channel B has nothing, so the existing send gate still refuses there.
        expect(await findConsent(db, chB, digits(PHONE_A))).toBeNull();
        expect(await findConsent(db, chA, digits(PHONE_B))).toBeNull();
        expect(await findConsent(db, chA, digits(PHONE_C))).toBeNull();
      }, MIGRATIONS));

    it('an existing dialog consent is kept', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const chA = await seedChannel(client, workspaceId, 'whatsapp');
        const earlier = await seedMember(client, workspaceId, 'ADMIN');
        await client.query(
          `INSERT INTO whatsapp_contact_consents
             (channel_id, contact_key, consented_by_user_id, consented_at, source)
           VALUES ($1, $2, $3, '2020-01-01T00:00:00Z', 'dialog')`,
          [chA, digits(PHONE_A), earlier],
        );
        const { svc } = build(db, client);
        const imp = await svc.create(workspaceId, ownerId, {
          ...plain,
          optIn: { channelId: chA, attested: true },
        });
        const res = await svc.addRows(workspaceId, ownerId, imp.id, {
          rows: [
            { phone: PHONE_A, optedIn: true },
            { phone: PHONE_B, optedIn: true },
          ],
        });
        expect(res.optInRecorded).toBe(1);

        const stored = await consents(client);
        const kept = stored.find((c) => c.contact_key === digits(PHONE_A));
        expect(kept).toMatchObject({
          consented_by_user_id: earlier,
          source: 'dialog',
          import_id: null,
        });
        expect(kept?.consented_at.toISOString()).toBe(
          '2020-01-01T00:00:00.000Z',
        );
        expect(
          stored.find((c) => c.contact_key === digits(PHONE_B)),
        ).toMatchObject({ source: 'import', consented_by_user_id: ownerId });
      }, MIGRATIONS));

    it('a deleted opt-in channel records nothing', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const chA = await seedChannel(client, workspaceId, 'whatsapp');
        const { svc } = build(db, client);
        const imp = await svc.create(workspaceId, ownerId, {
          ...plain,
          optIn: { channelId: chA, attested: true },
        });
        await client.query(`DELETE FROM social_media_channels WHERE id = $1`, [
          chA,
        ]);
        const stored = await importRow(client, imp.id);
        expect(stored.opt_in_channel_id).toBeNull();
        expect(stored.opt_in_attested_at).not.toBeNull();

        const res = await svc.addRows(workspaceId, ownerId, imp.id, { rows });
        expect(res.created).toBe(4);
        expect(res.optInRecorded).toBe(0);
        expect(await consents(client)).toEqual([]);
      }, MIGRATIONS));
  });

  it('rows past 10,000 in one import are 422 import.too_many_rows', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const { svc } = build(db, client);
      const imp = await svc.create(workspaceId, ownerId, plain);
      await client.query(
        `UPDATE contact_imports SET total = $2 WHERE id = $1`,
        [imp.id, IMPORT_ROWS_MAX - 1],
      );
      const err = await thrownBy(() =>
        svc.addRows(workspaceId, ownerId, imp.id, {
          rows: [{ phone: PHONE_A }, { phone: PHONE_B }],
        }),
      );
      expect((err as HttpException).getStatus()).toBe(422);
      expect(JSON.stringify((err as HttpException).getResponse())).toContain(
        'import.too_many_rows',
      );
      expect(await countOf(client, 'contacts')).toBe(0);

      // Exactly the last row still fits.
      const ok = await svc.addRows(workspaceId, ownerId, imp.id, {
        rows: [{ phone: PHONE_A }],
      });
      expect(ok.created).toBe(1);
    }, MIGRATIONS));

  it('a batch over the contact cap is 422 CONTACT_LIMIT and changes nothing', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const chA = await seedChannel(client, workspaceId, 'whatsapp');
      await client.query(
        `INSERT INTO contacts (workspace_id, name, phone_e164, source)
         SELECT $1, 'Seed ' || g, '+1555' || lpad(g::text, 8, '0'), 'manual'
           FROM generate_series(1, $2::int) g`,
        [workspaceId, CONTACT_CAP - 1],
      );
      const ali = await seedContact(client, workspaceId, {
        name: 'Ali',
        email: 'a@x.co',
      });
      const { svc } = build(db, client);
      const imp = await svc.create(workspaceId, ownerId, {
        ...plain,
        optIn: { channelId: chA, attested: true },
      });
      const contactsBefore = await countOf(client, 'contacts');

      const err = await thrownBy(() =>
        svc.addRows(workspaceId, ownerId, imp.id, {
          rows: [
            // Would fill Ali's phone (an update) and record a consent.
            { phone: PHONE_A, email: 'a@x.co', optedIn: true },
            { phone: PHONE_B, optedIn: true, tags: ['t'] },
          ],
        }),
      );
      expect(bodyOf(err).code).toBe('CONTACT_LIMIT');
      expect(bodyOf(err).details).toEqual({ remaining: 0 });
      expect(await countOf(client, 'contacts')).toBe(contactsBefore);
      expect(await consents(client)).toEqual([]);
      const stillAli = await client.query<{ phone_e164: string | null }>(
        `SELECT phone_e164 FROM contacts WHERE id = $1`,
        [ali],
      );
      expect(stillAli.rows[0].phone_e164).toBeNull();
      expect(await importRow(client, imp.id)).toMatchObject({
        total: 0,
        created: 0,
        updated: 0,
        unchanged: 0,
        invalid: 0,
        status: 'open',
      });
    }, MIGRATIONS));

  it("another user's import, or another workspace's, is 404 IMPORT_NOT_FOUND", () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const other = await seedWorkspace(client);
      const member = await seedMember(client, workspaceId, 'MEMBER');
      const { svc } = build(db, client);
      const imp = await svc.create(workspaceId, ownerId, plain);

      const attempts: Array<() => Promise<unknown>> = [
        () =>
          svc.addRows(workspaceId, member, imp.id, {
            rows: [{ phone: PHONE_A }],
          }),
        () =>
          svc.addRows(other.workspaceId, other.ownerId, imp.id, {
            rows: [{ phone: PHONE_A }],
          }),
        () => svc.finish(workspaceId, member, imp.id, {}),
        () => svc.finish(other.workspaceId, other.ownerId, imp.id, {}),
      ];
      for (const attempt of attempts) {
        const err = await thrownBy(attempt);
        expect((err as HttpException).getStatus()).toBe(404);
        expect(bodyOf(err).code).toBe('IMPORT_NOT_FOUND');
      }
      expect(await countOf(client, 'contacts')).toBe(0);
      expect((await importRow(client, imp.id)).status).toBe('open');
    }, MIGRATIONS));

  it('rows after finish are 409 IMPORT_FINISHED, and finish twice returns the same summary', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const { svc } = build(db, client);
      const imp = await svc.create(workspaceId, ownerId, plain);
      await svc.addRows(workspaceId, ownerId, imp.id, {
        rows: [{ phone: PHONE_A }],
      });

      const first = await svc.finish(workspaceId, ownerId, imp.id, {});
      expect(first).toEqual({
        id: imp.id,
        status: 'finished',
        total: 1,
        created: 1,
        updated: 0,
        unchanged: 0,
        invalid: 0,
      });
      expect(await svc.finish(workspaceId, ownerId, imp.id, {})).toEqual(first);

      const err = await thrownBy(() =>
        svc.addRows(workspaceId, ownerId, imp.id, {
          rows: [{ phone: PHONE_B }],
        }),
      );
      expect((err as HttpException).getStatus()).toBe(409);
      expect(bodyOf(err).code).toBe('IMPORT_FINISHED');
      expect(await countOf(client, 'contacts')).toBe(1);
    }, MIGRATIONS));

  it('finish adds clientInvalid to invalid once', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const { svc } = build(db, client);

      const one = await svc.create(workspaceId, ownerId, plain);
      await svc.addRows(workspaceId, ownerId, one.id, {
        rows: [{ name: 'x' }, { phone: '12' }],
      });
      const done = await svc.finish(workspaceId, ownerId, one.id, {
        clientInvalid: 3,
      });
      expect(done.invalid).toBe(5);
      const again = await svc.finish(workspaceId, ownerId, one.id, {
        clientInvalid: 3,
      });
      expect(again.invalid).toBe(5);

      const two = await svc.create(workspaceId, ownerId, plain);
      await svc.addRows(workspaceId, ownerId, two.id, {
        rows: [{ name: 'x' }, { phone: '12' }],
      });
      expect((await svc.finish(workspaceId, ownerId, two.id, {})).invalid).toBe(
        2,
      );
    }, MIGRATIONS));

  describe('match', () => {
    it('returns each matching contact once, with email matched in lower case', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const other = await seedWorkspace(client);
        const byPhone = await seedContact(client, workspaceId, {
          name: 'Ali',
          phone: PHONE_A,
        });
        const byEmail = await seedContact(client, workspaceId, {
          name: null,
          email: 'Ali@X.co',
        });
        await seedContact(client, workspaceId, { phone: PHONE_D });
        // Matches both the phone and the email list: still one entry.
        const both = await seedContact(client, workspaceId, {
          name: 'Both',
          phone: PHONE_C,
          email: 'both@x.co',
        });
        await seedContact(client, other.workspaceId, {
          phone: PHONE_B,
          email: 'ali@x.co',
        });
        const { svc } = build(db, client);

        const res = await svc.match(workspaceId, {
          phones: [PHONE_A, PHONE_B, PHONE_C],
          emails: ['ali@x.co', 'BOTH@x.co'],
        });
        const sorted = [...res.matches].sort((a, b) =>
          a.contactId.localeCompare(b.contactId),
        );
        expect(sorted).toEqual(
          [
            { contactId: byPhone, name: 'Ali', phone: PHONE_A, email: null },
            { contactId: byEmail, name: null, phone: null, email: 'Ali@X.co' },
            {
              contactId: both,
              name: 'Both',
              phone: PHONE_C,
              email: 'both@x.co',
            },
          ].sort((a, b) => a.contactId.localeCompare(b.contactId)),
        );

        expect(await svc.match(workspaceId, {})).toEqual({ matches: [] });
        expect(
          await svc.match(workspaceId, { phones: [], emails: [] }),
        ).toEqual({ matches: [] });
        expect(
          await svc.match(other.workspaceId, { emails: ['ali@x.co'] }),
        ).toMatchObject({ matches: [{ email: 'ali@x.co' }] });
      }, MIGRATIONS));

    it('writes nothing and is one query', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        await seedContact(client, workspaceId, { phone: PHONE_A });
        const before = await client.query<{ n: string; at: Date }>(
          `SELECT count(*) AS n, max(updated_at) AS at FROM contacts`,
        );
        const { svc } = build(db, client);

        const execute = jest.spyOn(db, 'execute');
        const select = jest.spyOn(db, 'select');
        const res = await svc.match(workspaceId, {
          phones: [PHONE_A, PHONE_B],
          emails: ['x@x.co'],
        });
        expect(res.matches).toHaveLength(1);
        expect(execute.mock.calls.length + select.mock.calls.length).toBe(1);

        const after = await client.query<{ n: string; at: Date }>(
          `SELECT count(*) AS n, max(updated_at) AS at FROM contacts`,
        );
        expect(after.rows[0]).toEqual(before.rows[0]);
      }, MIGRATIONS));
  });
});
