import type { PoolClient } from 'pg';
import {
  describeInboxDb,
  seedChannel,
  seedWorkspace,
  withInboxDb,
} from '../../inbox/testing/inbox-db';

/**
 * 0118 against a real (local) Postgres: applied twice by the harness (inside
 * INBOX_MIGRATIONS). Runs only with PLANNER_DB_TESTS=1 (see rollback-db.ts).
 */
async function conv(
  client: PoolClient,
  lastMessageAt: string,
): Promise<string> {
  const { workspaceId } = await seedWorkspace(client);
  const channelId = await seedChannel(client, workspaceId, 'whatsapp');
  const r = await client.query<{ id: string }>(
    `INSERT INTO inbox_conversations
       (workspace_id, channel_id, platform, kind, thread_key, status, last_message_at)
     VALUES ($1, $2, 'whatsapp', 'dm', $3, 'open', $4) RETURNING id`,
    [workspaceId, channelId, `${channelId}:t`, lastMessageAt],
  );
  return r.rows[0].id;
}

async function activity(client: PoolClient, id: string): Promise<string> {
  const r = await client.query<{ a: string }>(
    `SELECT to_char(last_activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS a
       FROM inbox_conversations WHERE id = $1`,
    [id],
  );
  return r.rows[0].a;
}

describeInboxDb('migration 0118 last reaction', () => {
  it('last_activity_at is the last message until a newer reaction, then the reaction', () =>
    withInboxDb(async (_db, client) => {
      const id = await conv(client, '2026-12-20T10:00:00.000Z');
      expect(await activity(client, id)).toBe('2026-12-20T10:00:00.000Z');

      // An older reaction never moves it back.
      await client.query(
        `UPDATE inbox_conversations SET last_reaction_at = '2026-12-19T00:00:00Z' WHERE id = $1`,
        [id],
      );
      expect(await activity(client, id)).toBe('2026-12-20T10:00:00.000Z');

      await client.query(
        `UPDATE inbox_conversations SET last_reaction_at = '2026-12-21T11:31:00Z' WHERE id = $1`,
        [id],
      );
      expect(await activity(client, id)).toBe('2026-12-21T11:31:00.000Z');

      // Cleared: back to the last message.
      await client.query(
        `UPDATE inbox_conversations SET last_reaction_at = NULL WHERE id = $1`,
        [id],
      );
      expect(await activity(client, id)).toBe('2026-12-20T10:00:00.000Z');
    }));

  it('adds every last_reaction_* column, nullable', () =>
    withInboxDb(async (_db, client) => {
      const r = await client.query<{
        column_name: string;
        data_type: string;
        is_nullable: string;
        is_generated: string;
      }>(
        `SELECT column_name, data_type, is_nullable, is_generated
           FROM information_schema.columns
          WHERE table_name = 'inbox_conversations'
            AND (column_name LIKE 'last_reaction_%' OR column_name = 'last_activity_at')
          ORDER BY column_name`,
      );
      expect(r.rows).toEqual([
        {
          column_name: 'last_activity_at',
          data_type: 'timestamp with time zone',
          is_nullable: 'NO',
          is_generated: 'ALWAYS',
        },
        {
          column_name: 'last_reaction_actor_key',
          data_type: 'text',
          is_nullable: 'YES',
          is_generated: 'NEVER',
        },
        {
          column_name: 'last_reaction_actor_label',
          data_type: 'text',
          is_nullable: 'YES',
          is_generated: 'NEVER',
        },
        {
          column_name: 'last_reaction_at',
          data_type: 'timestamp with time zone',
          is_nullable: 'YES',
          is_generated: 'NEVER',
        },
        {
          column_name: 'last_reaction_emoji',
          data_type: 'text',
          is_nullable: 'YES',
          is_generated: 'NEVER',
        },
        {
          column_name: 'last_reaction_from_me',
          data_type: 'boolean',
          is_nullable: 'YES',
          is_generated: 'NEVER',
        },
        {
          column_name: 'last_reaction_item_id',
          data_type: 'uuid',
          is_nullable: 'YES',
          is_generated: 'NEVER',
        },
      ]);
    }));

  it('indexes the list order on last_activity_at, like the last_message_at ones', () =>
    withInboxDb(async (_db, client) => {
      const r = await client.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes
          WHERE tablename = 'inbox_conversations'
            AND indexname IN ('inbox_conversations_all_activity_idx',
                              'inbox_conversations_view_activity_idx')
          ORDER BY indexname`,
      );
      expect(r.rows.map((x) => x.indexname)).toEqual([
        'inbox_conversations_all_activity_idx',
        'inbox_conversations_view_activity_idx',
      ]);
      expect(r.rows[0].indexdef).toMatch(
        /\(workspace_id, last_activity_at DESC, id DESC\) WHERE \(archived_at IS NULL\)/,
      );
      expect(r.rows[1].indexdef).toMatch(
        /\(workspace_id, status, last_activity_at DESC, id DESC\) WHERE \(archived_at IS NULL\)/,
      );
    }));
});
