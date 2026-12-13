import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../../planner/testing/rollback-db';

/**
 * 0107 against a real (local) Postgres: applied twice by the harness, then
 * the invariants the bridge leans on are exercised with raw SQL. Runs only
 * with PLANNER_DB_TESTS=1 (see rollback-db.ts).
 */
const FILE = '0107_maestro_whatsapp_agents.sql';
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

async function link(client: PoolClient, userId: string, workspaceId: string) {
  const r = await client.query<{ id: string }>(
    `INSERT INTO maestro_channel_links (user_id, channel, external_id, default_workspace_id)
     VALUES ($1, 'whatsapp', $2, $3) RETURNING id`,
    [userId, `wa-agent:${rand()}`, workspaceId],
  );
  return r.rows[0].id;
}

async function agent(
  client: PoolClient,
  p: {
    linkId: string;
    userId: string;
    status?: string;
    key?: string | null;
    fp?: string | null;
  },
) {
  return client.query(
    `INSERT INTO maestro_whatsapp_agents
       (link_id, user_id, status, api_key_encrypted, key_fingerprint, poll_offset)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      p.linkId,
      p.userId,
      p.status ?? 'awaiting_hello',
      p.key === undefined ? 'enc' : p.key,
      p.fp === undefined ? rand() : p.fp,
      '9223372036854775807',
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

describeDb('migration 0107 maestro whatsapp agents', () => {
  it('applies twice and keeps a signed 64-bit offset exact', async () => {
    const offset = await withRollbackDb([FILE], async (_db, client) => {
      const { userId, workspaceId } = await seed(client);
      const linkId = await link(client, userId, workspaceId);
      await agent(client, { linkId, userId });
      const r = await client.query<{ poll_offset: string }>(
        `SELECT poll_offset FROM maestro_whatsapp_agents WHERE link_id = $1`,
        [linkId],
      );
      return r.rows[0].poll_offset;
    });
    expect(offset).toBe('9223372036854775807');
  });

  it('one live row per user; disconnected rows do not count', async () => {
    const codes = await withRollbackDb([FILE], async (_db, client) => {
      const { userId, workspaceId } = await seed(client);
      await agent(client, {
        linkId: await link(client, userId, workspaceId),
        userId,
        status: 'disconnected',
        key: null,
        fp: null,
      });
      await agent(client, {
        linkId: await link(client, userId, workspaceId),
        userId,
      });
      const second = await link(client, userId, workspaceId);
      return expectSqlError(client, () =>
        agent(client, { linkId: second, userId }),
      );
    });
    expect(codes).toBe('23505');
  });

  it('one key cannot be bound twice', async () => {
    const code = await withRollbackDb([FILE], async (_db, client) => {
      const a = await seed(client);
      const b = await seed(client);
      await agent(client, {
        linkId: await link(client, a.userId, a.workspaceId),
        userId: a.userId,
        fp: 'same-fingerprint',
      });
      const l = await link(client, b.userId, b.workspaceId);
      return expectSqlError(client, () =>
        agent(client, { linkId: l, userId: b.userId, fp: 'same-fingerprint' }),
      );
    });
    expect(code).toBe('23505');
  });

  it.each([
    [
      'a disconnected row that still holds its key',
      'disconnected',
      'enc',
      'fp',
    ],
    ['a broken row that still holds its key', 'broken', 'enc', null],
    ['a live row without a key', 'active', null, null],
  ])('refuses %s (CHECK)', async (_n, status, key, fp) => {
    const code = await withRollbackDb([FILE], async (_db, client) => {
      const { userId, workspaceId } = await seed(client);
      const linkId = await link(client, userId, workspaceId);
      return expectSqlError(client, () =>
        agent(client, { linkId, userId, status, key, fp }),
      );
    });
    expect(code).toBe('23514');
  });

  it('deleting the link deletes the agent row (account deletion path)', async () => {
    const left = await withRollbackDb([FILE], async (_db, client) => {
      const { userId, workspaceId } = await seed(client);
      const linkId = await link(client, userId, workspaceId);
      await agent(client, { linkId, userId });
      await client.query(`DELETE FROM maestro_channel_links WHERE id = $1`, [
        linkId,
      ]);
      const r = await client.query(
        `SELECT 1 FROM maestro_whatsapp_agents WHERE link_id = $1`,
        [linkId],
      );
      return r.rowCount;
    });
    expect(left).toBe(0);
  });

  it('adds the bell type', async () => {
    const found = await withRollbackDb([FILE], async (_db, client) => {
      const r = await client.query(
        `SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'notification_type'
            AND e.enumlabel = 'maestro_bridge_disconnected'`,
      );
      return r.rowCount;
    });
    expect(found).toBe(1);
  });
});
