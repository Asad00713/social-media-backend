import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../../planner/testing/rollback-db';
import { seedChannel } from '../../inbox/testing/inbox-db';

/**
 * 0116 (and 0117) against a real (local) Postgres: applied twice by the harness, then
 * the invariants the contacts API leans on are exercised with raw SQL. Runs
 * only with PLANNER_DB_TESTS=1 (see rollback-db.ts).
 */
const FILES = [
  '0113_whatsapp_contacts.sql',
  '0114_whatsapp_contact_consents.sql',
  '0116_contacts.sql',
  '0117_contact_suppressions.sql',
];
const rand = () => Math.random().toString(36).slice(2, 10);

async function seed(client: PoolClient) {
  const u = await client.query<{ id: string }>(
    `INSERT INTO users (email, name) VALUES ($1, 'Asad') RETURNING id`,
    [`u-${rand()}@example.com`],
  );
  const userId = u.rows[0].id;
  const w = await client.query<{ id: string }>(
    `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
    [`w-${rand()}`, userId],
  );
  return { userId, workspaceId: w.rows[0].id };
}

function contact(
  client: PoolClient,
  workspaceId: string,
  p: {
    phone?: string | null;
    email?: string | null;
    source?: string;
  } = {},
) {
  return client.query(
    `INSERT INTO contacts (workspace_id, phone_e164, email, source)
     VALUES ($1, $2, $3, $4)`,
    [workspaceId, p.phone ?? null, p.email ?? null, p.source ?? 'manual'],
  );
}

/** Run inside a savepoint so an expected failure does not abort the harness tx. */
async function expectSqlError(client: PoolClient, fn: () => Promise<unknown>) {
  await client.query('SAVEPOINT expect_err');
  let code: string | undefined;
  try {
    await fn();
  } catch (e) {
    code = (e as { code?: string }).code;
  }
  await client.query('ROLLBACK TO SAVEPOINT expect_err');
  return code;
}

async function newImport(
  client: PoolClient,
  workspaceId: string,
  p: { channelId?: number | null; attested?: boolean } = {},
) {
  const r = await client.query<{ id: string }>(
    `INSERT INTO contact_imports
       (workspace_id, file_name, format, opt_in_channel_id, opt_in_attested_at)
     VALUES ($1, 'a.csv', 'csv', $2, CASE WHEN $3::boolean THEN now() END)
     RETURNING id`,
    [workspaceId, p.channelId ?? null, p.attested ?? false],
  );
  return r.rows[0].id;
}

describeDb('migration 0116 contacts', () => {
  it('a contact needs a phone or an email', async () => {
    const code = await withRollbackDb(FILES, async (_db, client) => {
      const { workspaceId } = await seed(client);
      return expectSqlError(client, () => contact(client, workspaceId));
    });
    expect(code).toBe('23514');
  });

  it('one phone per workspace', async () => {
    const out = await withRollbackDb(FILES, async (_db, client) => {
      const a = await seed(client);
      const b = await seed(client);
      await contact(client, a.workspaceId, { phone: '+923001234567' });
      const sameWorkspace = await expectSqlError(client, () =>
        contact(client, a.workspaceId, { phone: '+923001234567' }),
      );
      await contact(client, b.workspaceId, { phone: '+923001234567' });
      const rows = await client.query(
        `SELECT 1 FROM contacts WHERE phone_e164 = '+923001234567'
          AND workspace_id IN ($1, $2)`,
        [a.workspaceId, b.workspaceId],
      );
      return { sameWorkspace, rows: rows.rowCount };
    });
    expect(out).toEqual({ sameWorkspace: '23505', rows: 2 });
  });

  it('email is unique case-insensitively', async () => {
    const code = await withRollbackDb(FILES, async (_db, client) => {
      const { workspaceId } = await seed(client);
      await contact(client, workspaceId, { email: 'A@x.com' });
      return expectSqlError(client, () =>
        contact(client, workspaceId, { email: 'a@x.com' }),
      );
    });
    expect(code).toBe('23505');
  });

  it('tags default to an empty array and source is checked', async () => {
    const out = await withRollbackDb(FILES, async (_db, client) => {
      const { workspaceId } = await seed(client);
      await contact(client, workspaceId, { phone: '+923001234567' });
      const r = await client.query<{ tags: string[] }>(
        `SELECT tags FROM contacts WHERE workspace_id = $1`,
        [workspaceId],
      );
      const bad = await expectSqlError(client, () =>
        contact(client, workspaceId, {
          phone: '+923001234568',
          source: 'other',
        }),
      );
      const google = await expectSqlError(client, () =>
        contact(client, workspaceId, {
          phone: '+923001234569',
          source: 'google',
        }),
      );
      return { tags: r.rows[0].tags, bad, google };
    });
    expect(out).toEqual({ tags: [], bad: '23514', google: '23514' });
  });

  it('a consent written the old way reads source dialog', async () => {
    const out = await withRollbackDb(FILES, async (_db, client) => {
      const { workspaceId } = await seed(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      // The same column list as recordConsent: no source, no import_id.
      await client.query(
        `INSERT INTO whatsapp_contact_consents
           (channel_id, contact_key, consented_by_user_id)
         VALUES ($1, '923001234567', NULL)`,
        [channelId],
      );
      const r = await client.query<{
        source: string;
        import_id: string | null;
      }>(
        `SELECT source, import_id FROM whatsapp_contact_consents
          WHERE channel_id = $1`,
        [channelId],
      );
      const bad = await expectSqlError(client, () =>
        client.query(
          `INSERT INTO whatsapp_contact_consents (channel_id, contact_key, source)
           VALUES ($1, '923001234568', 'x')`,
          [channelId],
        ),
      );
      return { row: r.rows[0], bad };
    });
    expect(out.row).toEqual({ source: 'dialog', import_id: null });
    expect(out.bad).toBe('23514');
  });

  it('deleting an import keeps the consent and clears import_id', async () => {
    const out = await withRollbackDb(FILES, async (_db, client) => {
      const { workspaceId } = await seed(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const importId = await newImport(client, workspaceId, {
        channelId,
        attested: true,
      });
      await client.query(
        `INSERT INTO whatsapp_contact_consents
           (channel_id, contact_key, source, import_id)
         VALUES ($1, '923001234567', 'import', $2)`,
        [channelId, importId],
      );
      await client.query(`DELETE FROM contact_imports WHERE id = $1`, [
        importId,
      ]);
      const r = await client.query<{
        source: string;
        import_id: string | null;
      }>(
        `SELECT source, import_id FROM whatsapp_contact_consents
          WHERE channel_id = $1`,
        [channelId],
      );
      return r.rows;
    });
    expect(out).toEqual([{ source: 'import', import_id: null }]);
  });

  it('deleting the workspace removes its contacts and imports', async () => {
    const out = await withRollbackDb(FILES, async (_db, client) => {
      const { workspaceId } = await seed(client);
      await contact(client, workspaceId, { phone: '+923001234567' });
      await newImport(client, workspaceId);
      await client.query(`DELETE FROM workspace WHERE id = $1`, [workspaceId]);
      const c = await client.query(
        `SELECT 1 FROM contacts WHERE workspace_id = $1`,
        [workspaceId],
      );
      const i = await client.query(
        `SELECT 1 FROM contact_imports WHERE workspace_id = $1`,
        [workspaceId],
      );
      return { contacts: c.rowCount, imports: i.rowCount };
    });
    expect(out).toEqual({ contacts: 0, imports: 0 });
  });

  it('0117: one suppression per workspace and phone, removed with the workspace', async () => {
    const out = await withRollbackDb(FILES, async (_db, client) => {
      const a = await seed(client);
      const b = await seed(client);
      const suppress = (workspaceId: string) =>
        client.query(
          `INSERT INTO contact_suppressions (workspace_id, phone_e164)
           VALUES ($1, '+923001234567')`,
          [workspaceId],
        );
      await suppress(a.workspaceId);
      const twice = await expectSqlError(client, () => suppress(a.workspaceId));
      await suppress(b.workspaceId);
      await client.query(`DELETE FROM workspace WHERE id = $1`, [
        a.workspaceId,
      ]);
      const r = await client.query<{ workspace_id: string }>(
        `SELECT workspace_id FROM contact_suppressions
          WHERE workspace_id IN ($1, $2)`,
        [a.workspaceId, b.workspaceId],
      );
      return { twice, left: r.rows.map((x) => x.workspace_id) };
    });
    expect(out.twice).toBe('23505');
    expect(out.left).toHaveLength(1);
  });

  it('a deleted opt-in channel clears opt_in_channel_id and keeps the import', async () => {
    const out = await withRollbackDb(FILES, async (_db, client) => {
      const { workspaceId } = await seed(client);
      const channelId = await seedChannel(client, workspaceId, 'whatsapp');
      const importId = await newImport(client, workspaceId, {
        channelId,
        attested: true,
      });
      await client.query(`DELETE FROM social_media_channels WHERE id = $1`, [
        channelId,
      ]);
      const r = await client.query<{
        opt_in_channel_id: number | null;
        attested: boolean;
      }>(
        `SELECT opt_in_channel_id, opt_in_attested_at IS NOT NULL AS attested
           FROM contact_imports WHERE id = $1`,
        [importId],
      );
      // The CHECK still refuses a channel without the attestation.
      const bad = await expectSqlError(client, async () => {
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        await newImport(client, workspaceId, {
          channelId: ch,
          attested: false,
        });
      });
      return { rows: r.rows, bad };
    });
    expect(out.rows).toEqual([{ opt_in_channel_id: null, attested: true }]);
    expect(out.bad).toBe('23514');
  });
});
