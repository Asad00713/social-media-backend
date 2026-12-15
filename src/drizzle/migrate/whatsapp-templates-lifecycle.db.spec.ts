import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import {
  assertLocalDatabase,
  describeDb,
  withRollbackDb,
} from '../../planner/testing/rollback-db';

/**
 * 0109 / 0110 (WhatsApp templates lifecycle) against a real, LOCAL Postgres.
 * Runs only with PLANNER_DB_TESTS=1 (see rollback-db.ts), and refuses to run
 * at all unless DATABASE_URL points at localhost / 127.0.0.1 (the beforeAll
 * below, on top of the same check inside withRollbackDb). Every case runs in
 * a transaction that is ALWAYS rolled back.
 *
 * The harness applies each listed file twice before the test body runs, which
 * is the "apply twice" proof. Run with --runInBand (see rollback-db.ts).
 *
 * The duplicate-cleanup cases do NOT use the harness to apply 0109: they need
 * the pre-0109 shape (two rows of one WABA name on two channels), so they
 * seed first and then execute the file themselves. The local database may
 * already be past 0109, so each of them drops the new partial unique index
 * inside the transaction first (the rollback restores it).
 */
const MIGRATIONS_DIR = join(
  __dirname,
  '..',
  '..',
  '..',
  'drizzle',
  'migrations',
);
const FILE_0109 = '0109_whatsapp_templates_lifecycle.sql';
const FILE_0110 = '0110_whatsapp_template_notification.sql';
const UNIQUE_INDEX = 'whatsapp_templates_ws_waba_name_lang_uq';
const rand = () => Math.random().toString(36).slice(2, 10);

/** The owner's own database. HARD RULE: no spec touches it, not even in a
 *  transaction that always rolls back. Throws before any connection is made. */
const OWNER_DATABASE_NAME = 'schedura';

export function assertNotOwnerDatabase(url: string | undefined): void {
  if (!url) throw new Error('DATABASE_URL is not set');
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  if (name.toLowerCase() === OWNER_DATABASE_NAME) {
    throw new Error(
      `Refusing to run DB specs against the "${OWNER_DATABASE_NAME}" database. ` +
        'Point DATABASE_URL at a scratch database.',
    );
  }
}

interface Seeded {
  userId: string;
  workspaceId: string;
  channel1: string;
  channel2: string;
  wabaId: string;
}

async function seedUser(client: PoolClient): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO users (email, name) VALUES ($1, 'Asad') RETURNING id`,
    [`u-${rand()}@example.com`],
  );
  return r.rows[0].id;
}

async function seedChannel(
  client: PoolClient,
  workspaceId: string,
  userId: string,
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO social_media_channels
       (workspace_id, platform, account_type, platform_account_id, account_name, access_token, connected_by_user_id)
     VALUES ($1, 'whatsapp', 'business', $2, $2, 'x', $3) RETURNING id`,
    [workspaceId, `wa-${rand()}`, userId],
  );
  return r.rows[0].id;
}

/** One user, one workspace, two whatsapp channels of ONE WABA. The channels
 *  are inserted in order, so channel1 has the lower id. */
async function seed(client: PoolClient): Promise<Seeded> {
  const userId = await seedUser(client);
  const w = await client.query<{ id: string }>(
    `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
    [`w-${rand()}`, userId],
  );
  const workspaceId = w.rows[0].id;
  const channel1 = await seedChannel(client, workspaceId, userId);
  const channel2 = await seedChannel(client, workspaceId, userId);
  return { userId, workspaceId, channel1, channel2, wabaId: `waba-${rand()}` };
}

interface TemplateRow {
  channelId: string;
  name?: string;
  language?: string;
  status?: string;
  /** undefined = a generated id, null = no Meta id (a draft / SUBMITTING). */
  metaId?: string | null;
}

/** Only columns that exist before 0109, so it also works on the pre-0109 shape. */
function template(client: PoolClient, s: Seeded, t: TemplateRow) {
  return client.query<{ id: string }>(
    `INSERT INTO whatsapp_message_templates
       (workspace_id, channel_id, waba_id, meta_template_id, name, language, category, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'UTILITY', $7) RETURNING id`,
    [
      s.workspaceId,
      t.channelId,
      s.wabaId,
      t.metaId === undefined ? `meta-${rand()}` : t.metaId,
      t.name ?? 'order_update',
      t.language ?? 'en_US',
      t.status ?? 'APPROVED',
    ],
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

/** Rows of one (workspace, waba) pair, as `name|language|channel|status`. */
async function rowsOf(client: PoolClient, s: Seeded): Promise<string[]> {
  const r = await client.query<{ k: string }>(
    `SELECT name || '|' || language || '|' || channel_id || '|' || status AS k
       FROM whatsapp_message_templates
      WHERE workspace_id = $1 AND waba_id = $2
      ORDER BY name, language, channel_id, status`,
    [s.workspaceId, s.wabaId],
  );
  return r.rows.map((x) => x.k);
}

const dropUniqueIndex = (client: PoolClient) =>
  client.query(`DROP INDEX IF EXISTS ${UNIQUE_INDEX}`);

describeDb('migrations 0109/0110 whatsapp templates', () => {
  beforeAll(() => {
    // Belt and braces: withRollbackDb checks too, but a spec that writes
    // fixtures must say so itself. Never the owner's DB, never prod. The
    // name check comes first and runs before any query.
    assertNotOwnerDatabase(process.env.DATABASE_URL);
    assertLocalDatabase(process.env.DATABASE_URL);
  });

  it('applies twice and leaves the new shape behind', async () => {
    const shape = await withRollbackDb(
      [FILE_0109, FILE_0110],
      async (_d, c) => {
        const tables = await c.query<{ t: string }>(
          `SELECT table_name AS t FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY 1`,
          [
            [
              'whatsapp_saved_places',
              'whatsapp_template_events',
              'whatsapp_template_name_locks',
              'whatsapp_waba_states',
            ],
          ],
        );
        const col = await c.query<{ is_nullable: string }>(
          `SELECT is_nullable FROM information_schema.columns
          WHERE table_name = 'whatsapp_message_templates'
            AND column_name = 'meta_template_id'`,
        );
        const idx = await c.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes
          WHERE tablename = 'whatsapp_message_templates'
            AND indexname = ANY($1) ORDER BY 1`,
          [
            [
              UNIQUE_INDEX,
              'whatsapp_templates_ws_waba_name_idx',
              'whatsapp_templates_channel_name_lang_uq',
            ],
          ],
        );
        return {
          tables: tables.rows.map((r) => r.t),
          metaIdNullable: col.rows[0].is_nullable,
          // Sorted here, not by the database: indexname collation must not
          // decide the order this test expects.
          indexes: idx.rows.map((r) => r.indexname).sort(),
        };
      },
    );
    expect(shape.tables).toEqual([
      'whatsapp_saved_places',
      'whatsapp_template_events',
      'whatsapp_template_name_locks',
      'whatsapp_waba_states',
    ]);
    expect(shape.metaIdNullable).toBe('YES');
    // The old per-channel index is gone; the two new ones exist.
    expect(shape.indexes).toEqual(
      [UNIQUE_INDEX, 'whatsapp_templates_ws_waba_name_idx'].sort(),
    );
  });

  it('allows two DRAFT rows with the same (workspace, waba, name, language)', async () => {
    const n = await withRollbackDb([FILE_0109, FILE_0110], async (_d, c) => {
      const s = await seed(c);
      await template(c, s, {
        channelId: s.channel1,
        status: 'DRAFT',
        metaId: null,
      });
      await template(c, s, {
        channelId: s.channel1,
        status: 'DRAFT',
        metaId: null,
      });
      await template(c, s, {
        channelId: s.channel2,
        status: 'DRAFT',
        metaId: null,
      });
      return (await rowsOf(c, s)).length;
    });
    expect(n).toBe(3);
  });

  it('a draft may share name and language with a non-draft row', async () => {
    const n = await withRollbackDb([FILE_0109, FILE_0110], async (_d, c) => {
      const s = await seed(c);
      await template(c, s, { channelId: s.channel1, status: 'PENDING' });
      await template(c, s, {
        channelId: s.channel2,
        status: 'DRAFT',
        metaId: null,
      });
      return (await rowsOf(c, s)).length;
    });
    expect(n).toBe(2);
  });

  it('a SUBMITTING row collides with a PENDING row of the same name+language', async () => {
    const code = await withRollbackDb([FILE_0109, FILE_0110], async (_d, c) => {
      const s = await seed(c);
      await template(c, s, { channelId: s.channel1, status: 'PENDING' });
      // A different number of the same WABA: the group is the WABA.
      return expectSqlError(c, () =>
        template(c, s, {
          channelId: s.channel2,
          status: 'SUBMITTING',
          metaId: null,
        }),
      );
    });
    expect(code).toBe('23505');
  });

  it('a draft may have a NULL meta_template_id', async () => {
    const stored = await withRollbackDb(
      [FILE_0109, FILE_0110],
      async (_d, c) => {
        const s = await seed(c);
        const r = await template(c, s, {
          channelId: s.channel1,
          status: 'DRAFT',
          metaId: null,
        });
        const back = await c.query<{ meta_template_id: string | null }>(
          `SELECT meta_template_id FROM whatsapp_message_templates WHERE id = $1`,
          [r.rows[0].id],
        );
        return back.rows[0].meta_template_id;
      },
    );
    expect(stored).toBeNull();
  });

  it('deleting a template cascades its events', async () => {
    const left = await withRollbackDb([FILE_0109, FILE_0110], async (_d, c) => {
      const s = await seed(c);
      const t = await template(c, s, {
        channelId: s.channel1,
        status: 'DRAFT',
        metaId: null,
      });
      const id = t.rows[0].id;
      await c.query(
        `INSERT INTO whatsapp_template_events
           (template_id, workspace_id, type, to_status, actor_user_id)
         VALUES ($1, $2, 'created', 'DRAFT', $3)`,
        [id, s.workspaceId, s.userId],
      );
      const before = await c.query(
        `SELECT 1 FROM whatsapp_template_events WHERE template_id = $1`,
        [id],
      );
      await c.query(`DELETE FROM whatsapp_message_templates WHERE id = $1`, [
        id,
      ]);
      const after = await c.query(
        `SELECT 1 FROM whatsapp_template_events WHERE template_id = $1`,
        [id],
      );
      return { before: before.rowCount, after: after.rowCount };
    });
    expect(left).toEqual({ before: 1, after: 0 });
  });

  it('deleting a user nulls created_by_user_id and actor_user_id', async () => {
    const out = await withRollbackDb([FILE_0109, FILE_0110], async (_d, c) => {
      const s = await seed(c);
      // A user who owns nothing else (workspace.owner_id is RESTRICT).
      const author = await seedUser(c);
      const t = await c.query<{ id: string }>(
        `INSERT INTO whatsapp_message_templates
           (workspace_id, channel_id, waba_id, name, language, category, status,
            created_by_user_id)
         VALUES ($1, $2, $3, 'order_update', 'en_US', 'UTILITY', 'DRAFT', $4)
         RETURNING id`,
        [s.workspaceId, s.channel1, s.wabaId, author],
      );
      const e = await c.query<{ id: string }>(
        `INSERT INTO whatsapp_template_events
           (template_id, workspace_id, type, actor_user_id)
         VALUES ($1, $2, 'created', $3) RETURNING id`,
        [t.rows[0].id, s.workspaceId, author],
      );
      await c.query(`DELETE FROM users WHERE id = $1`, [author]);
      const tr = await c.query<{ created_by_user_id: string | null }>(
        `SELECT created_by_user_id FROM whatsapp_message_templates WHERE id = $1`,
        [t.rows[0].id],
      );
      const er = await c.query<{ actor_user_id: string | null }>(
        `SELECT actor_user_id FROM whatsapp_template_events WHERE id = $1`,
        [e.rows[0].id],
      );
      return {
        templateRows: tr.rowCount,
        createdBy: tr.rows[0]?.created_by_user_id,
        eventRows: er.rowCount,
        actor: er.rows[0]?.actor_user_id,
      };
    });
    // The rows survive; only the pointers are cleared.
    expect(out).toEqual({
      templateRows: 1,
      createdBy: null,
      eventRows: 1,
      actor: null,
    });
  });

  it('enum has whatsapp_template_update', async () => {
    const found = await withRollbackDb([FILE_0110], async (_d, c) => {
      const r = await c.query(
        `SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'notification_type'
            AND e.enumlabel = 'whatsapp_template_update'`,
      );
      return r.rowCount;
    });
    expect(found).toBe(1);
  });

  describe('duplicate cleanup (0109 DELETE)', () => {
    const sql0109 = () => readFileSync(join(MIGRATIONS_DIR, FILE_0109), 'utf8');

    it('keeps the lower channel row', async () => {
      const rows = await withRollbackDb([], async (_d, c) => {
        const s = await seed(c);
        await dropUniqueIndex(c);
        // Higher channel first, so insert order cannot be what is kept.
        await template(c, s, { channelId: s.channel2 });
        await template(c, s, { channelId: s.channel1 });
        // A pair that does not collide must be left alone.
        await template(c, s, { channelId: s.channel2, name: 'other_name' });
        await c.query(sql0109());
        const left = await rowsOf(c, s);
        const idx = await c.query(
          `SELECT 1 FROM pg_indexes WHERE indexname = $1`,
          [UNIQUE_INDEX],
        );
        return {
          left,
          lower: s.channel1,
          higher: s.channel2,
          indexBuilt: idx.rowCount,
        };
      });
      expect(rows.left).toEqual([
        `order_update|en_US|${rows.lower}|APPROVED`,
        `other_name|en_US|${rows.higher}|APPROVED`,
      ]);
      // With the extra copy gone, the new unique index could be built.
      expect(rows.indexBuilt).toBe(1);
    });

    it('a draft that collides on name and language with a Meta row survives', async () => {
      const rows = await withRollbackDb([], async (_d, c) => {
        const s = await seed(c);
        await dropUniqueIndex(c);
        // Meta row on the LOWER channel, draft on the HIGHER one: exactly
        // the pair the DELETE would pick the draft out of, were it not
        // scoped to non-draft rows. The draft keeps a Meta id so this also
        // runs on the pre-0109 shape (meta_template_id NOT NULL there); the
        // NULL-id side is covered below.
        await template(c, s, { channelId: s.channel1, status: 'APPROVED' });
        await template(c, s, { channelId: s.channel2, status: 'DRAFT' });
        // And the reverse: draft on the lower channel, Meta row on the higher.
        await template(c, s, {
          channelId: s.channel1,
          name: 'reverse',
          status: 'DRAFT',
        });
        await template(c, s, {
          channelId: s.channel2,
          name: 'reverse',
          status: 'APPROVED',
        });
        await c.query(sql0109());
        return { left: await rowsOf(c, s), s };
      });
      expect(rows.left).toEqual([
        `order_update|en_US|${rows.s.channel1}|APPROVED`,
        `order_update|en_US|${rows.s.channel2}|DRAFT`,
        `reverse|en_US|${rows.s.channel1}|DRAFT`,
        `reverse|en_US|${rows.s.channel2}|APPROVED`,
      ]);
    });

    it('a row without a Meta id (SUBMITTING) is never deleted either', async () => {
      const rows = await withRollbackDb(
        [FILE_0109, FILE_0110],
        async (_d, c) => {
          const s = await seed(c);
          // The harness already applied 0109; open the guard so the colliding
          // rows can exist, then run ONLY the DELETE statement from the file.
          await dropUniqueIndex(c);
          const del = sql0109().match(
            /DELETE FROM "whatsapp_message_templates"[\s\S]*?;/,
          );
          if (!del) throw new Error('0109 DELETE statement not found');
          // Higher channel has no Meta id.
          await template(c, s, { channelId: s.channel1, status: 'PENDING' });
          await template(c, s, {
            channelId: s.channel2,
            status: 'SUBMITTING',
            metaId: null,
          });
          // Lower channel has no Meta id.
          await template(c, s, {
            channelId: s.channel1,
            name: 'reverse',
            status: 'SUBMITTING',
            metaId: null,
          });
          await template(c, s, {
            channelId: s.channel2,
            name: 'reverse',
            status: 'PENDING',
          });
          // Positive control: a plain Meta-vs-Meta pair under another name.
          // The DELETE must remove the higher channel's row in this same
          // run, so a statement that matched nothing would fail the test.
          await template(c, s, {
            channelId: s.channel1,
            name: 'control',
            status: 'PENDING',
          });
          await template(c, s, {
            channelId: s.channel2,
            name: 'control',
            status: 'PENDING',
          });
          await c.query(del[0]);
          return { left: await rowsOf(c, s), s };
        },
      );
      expect(rows.left).toEqual([
        // The control: only the lower channel's copy is left.
        `control|en_US|${rows.s.channel1}|PENDING`,
        `order_update|en_US|${rows.s.channel1}|PENDING`,
        `order_update|en_US|${rows.s.channel2}|SUBMITTING`,
        `reverse|en_US|${rows.s.channel1}|SUBMITTING`,
        `reverse|en_US|${rows.s.channel2}|PENDING`,
      ]);
    });
  });
});

// No database needed: runs on every `jest`, so the guard itself is covered.
describe('assertNotOwnerDatabase', () => {
  it('refuses the owner database, whatever the host, case or query string', () => {
    for (const url of [
      'postgresql://u:p@localhost:5432/schedura',
      'postgresql://u:p@127.0.0.1:5432/Schedura?sslmode=disable',
      'postgresql://u:p@localhost/schedura',
    ]) {
      expect(() => assertNotOwnerDatabase(url)).toThrow(/"schedura"/);
    }
  });

  it('allows any other database name, including near misses', () => {
    for (const url of [
      'postgresql://u:p@localhost:5432/schedura_test',
      'postgresql://u:p@localhost:5432/myschedura',
      'postgresql://u:p@localhost:5432/postgres',
    ]) {
      expect(() => assertNotOwnerDatabase(url)).not.toThrow();
    }
  });

  it('throws when DATABASE_URL is unset', () => {
    expect(() => assertNotOwnerDatabase(undefined)).toThrow(/not set/);
  });
});
