import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import { assertLocalDatabase } from '../../planner/testing/rollback-db';
import {
  describeInboxDb,
  seedChannel,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';

/**
 * 0111: statuses become 'open' | 'later'. Runs only with PLANNER_DB_TESTS=1
 * against a LOCAL database, every case in a transaction that is rolled back.
 * The harness applies every inbox migration (0111 included) twice first,
 * which is the "apply twice" proof.
 */
const FILE_0111 = readFileSync(
  join(
    __dirname,
    '..',
    '..',
    '..',
    'drizzle',
    'migrations',
    '0111_inbox_open_status.sql',
  ),
  'utf8',
);

async function seedConv(
  client: PoolClient,
  w: string,
  ch: number,
  key: string,
  status?: string,
) {
  const later = status === 'later';
  const r = await client.query<{ id: string }>(
    status === undefined
      ? `INSERT INTO inbox_conversations
           (workspace_id, channel_id, platform, kind, thread_key, last_message_at)
         VALUES ($1,$2,'facebook','dm',$3,now()) RETURNING id`
      : `INSERT INTO inbox_conversations
           (workspace_id, channel_id, platform, kind, thread_key, last_message_at,
            status, later_until)
         VALUES ($1,$2,'facebook','dm',$3,now(),$4,$5) RETURNING id`,
    status === undefined
      ? [w, ch, key]
      : [w, ch, key, status, later ? new Date(Date.now() + 3600_000) : null],
  );
  return r.rows[0].id;
}

async function statusOf(client: PoolClient, id: string): Promise<string> {
  const r = await client.query<{ status: string }>(
    `SELECT status FROM inbox_conversations WHERE id = $1`,
    [id],
  );
  return r.rows[0].status;
}

/** Run inside a savepoint so an expected failure does not abort the harness tx. */
async function sqlErrorOf(
  client: PoolClient,
  fn: () => Promise<unknown>,
): Promise<{ code?: string; constraint?: string }> {
  await client.query('SAVEPOINT expect_err');
  let out: { code?: string; constraint?: string } = {};
  try {
    await fn();
  } catch (e) {
    out = e as { code?: string; constraint?: string };
  }
  await client.query('ROLLBACK TO SAVEPOINT expect_err');
  return { code: out.code, constraint: out.constraint };
}

describeInboxDb('migration 0111 inbox open status', () => {
  beforeAll(() => {
    assertLocalDatabase(process.env.DATABASE_URL);
  });

  it('turns to_reply and done into open, leaves later alone', () =>
    withInboxDb(async (_db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'facebook');
      // Rows an old process could still write: legacy values are allowed.
      const a = await seedConv(client, workspaceId, ch, `${ch}:a`, 'to_reply');
      const b = await seedConv(client, workspaceId, ch, `${ch}:b`, 'done');
      const c = await seedConv(client, workspaceId, ch, `${ch}:c`, 'later');
      await client.query(FILE_0111);
      expect([
        await statusOf(client, a),
        await statusOf(client, b),
        await statusOf(client, c),
      ]).toEqual(['open', 'open', 'later']);
    }));

  it('a legacy status is still accepted while old processes drain', () =>
    withInboxDb(async (_db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'facebook');
      const id = await seedConv(client, workspaceId, ch, `${ch}:d`, 'done');
      expect(await statusOf(client, id)).toBe('done');
    }));

  it('an unknown status is refused', () =>
    withInboxDb(async (_db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'facebook');
      const err = await sqlErrorOf(client, () =>
        seedConv(client, workspaceId, ch, `${ch}:x`, 'closed'),
      );
      expect(err).toEqual({
        code: '23514',
        constraint: 'inbox_conversations_status_chk',
      });
    }));

  it('a new row defaults to open', () =>
    withInboxDb(async (_db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ch = await seedChannel(client, workspaceId, 'facebook');
      const id = await seedConv(client, workspaceId, ch, `${ch}:n`);
      expect(await statusOf(client, id)).toBe('open');
    }));

  it('the All index exists', () =>
    withInboxDb(async (_db, client) => {
      const r = await client.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes
          WHERE tablename = 'inbox_conversations'
            AND indexname = 'inbox_conversations_all_idx'`,
      );
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0].indexdef).toContain(
        '(workspace_id, last_message_at DESC, id DESC)',
      );
      expect(r.rows[0].indexdef).toContain('WHERE (archived_at IS NULL)');
    }));
});
