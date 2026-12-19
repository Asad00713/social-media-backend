import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import { assertLocalDatabase } from '../../planner/testing/rollback-db';
import {
  describeInboxDb,
  seedChannel,
  seedItem,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';

/**
 * 0115: is_group and last_attachment_kind, with their backfills. Runs only
 * with PLANNER_DB_TESTS=1 against a LOCAL database, every case in a
 * transaction that is rolled back. The harness applies every inbox migration
 * (0115 included) twice first; each case then seeds rows as an old process
 * would have left them and runs the file again.
 */
const FILE_0115 = readFileSync(
  join(
    __dirname,
    '..',
    '..',
    '..',
    'drizzle',
    'migrations',
    '0115_inbox_conversations_is_group.sql',
  ),
  'utf8',
);

const T0 = new Date('2026-12-18T10:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

/** A conversation as the old code wrote it: defaults for both new columns. */
async function seedConv(
  client: PoolClient,
  w: string,
  ch: number,
  platform: string,
  key: string,
  opts: { kind?: string; snippet?: string | null } = {},
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO inbox_conversations
       (workspace_id, channel_id, platform, kind, thread_key, last_message_at,
        last_snippet)
     VALUES ($1, $2, $3, $4, $5, now(), $6) RETURNING id`,
    [
      w,
      ch,
      platform,
      opts.kind ?? 'dm',
      key,
      opts.snippet === undefined ? 'hi' : opts.snippet,
    ],
  );
  return r.rows[0].id;
}

async function rowOf(
  client: PoolClient,
  id: string,
): Promise<{
  is_group: boolean;
  last_attachment_kind: string | null;
  updated_at: Date;
}> {
  const r = await client.query<{
    is_group: boolean;
    last_attachment_kind: string | null;
    updated_at: Date;
  }>(
    `SELECT is_group, last_attachment_kind, updated_at
       FROM inbox_conversations WHERE id = $1`,
    [id],
  );
  return r.rows[0];
}

describeInboxDb('migration 0115 inbox conversations is_group', () => {
  beforeAll(() => {
    assertLocalDatabase(process.env.DATABASE_URL);
  });

  it('marks a Discord guild conversation, never a Discord DM, an /ask DM, a comment thread or another platform', () =>
    withInboxDb(async (_db, client) => {
      const { workspaceId: w } = await seedWorkspace(client);
      const dc = await seedChannel(client, w, 'discord');
      const ig = await seedChannel(client, w, 'instagram');
      const item = (
        ch: number,
        platform: string,
        cid: string,
        metadata: Record<string, unknown>,
        type: 'dm' | 'comment' = 'dm',
      ) =>
        seedItem(client, {
          workspaceId: w,
          channelId: ch,
          platform,
          type,
          conversationId: type === 'dm' ? cid : null,
          platformPostId: type === 'comment' ? cid : null,
          text: 'hello',
          platformCreatedAt: at(0),
          metadata,
        });

      const guild = await item(dc, 'discord', 'g', { guildId: 'g1' });
      // An older guild item followed by one without the key still counts.
      await item(dc, 'discord', 'g', {});
      const dm = await item(dc, 'discord', 'd', { guildId: '' });
      const ask = await item(dc, 'discord', 'a', {
        guildId: 'g1',
        source: 'slash:ask',
      });
      const thread = await item(
        dc,
        'discord',
        'post-1',
        { guildId: 'g1' },
        'comment',
      );
      const other = await item(ig, 'instagram', 'i', { guildId: 'g1' });

      const ids = {
        guild: await seedConv(client, w, dc, 'discord', guild.threadKey!),
        dm: await seedConv(client, w, dc, 'discord', dm.threadKey!),
        ask: await seedConv(client, w, dc, 'discord', ask.threadKey!),
        thread: await seedConv(client, w, dc, 'discord', thread.threadKey!, {
          kind: 'comment_thread',
        }),
        other: await seedConv(client, w, ig, 'instagram', other.threadKey!),
      };

      await client.query(FILE_0115);
      const groups: Record<string, boolean> = {};
      for (const [name, id] of Object.entries(ids)) {
        groups[name] = (await rowOf(client, id)).is_group;
      }
      expect(groups).toEqual({
        guild: true,
        dm: false,
        ask: false,
        thread: false,
        other: false,
      });
    }));

  it('backfills the attachment kind of an empty-snippet conversation from its latest item only', () =>
    withInboxDb(async (_db, client) => {
      const { workspaceId: w } = await seedWorkspace(client);
      const ch = await seedChannel(client, w, 'whatsapp');
      const wa = (
        cid: string,
        min: number,
        metadata: Record<string, unknown>,
      ) =>
        seedItem(client, {
          workspaceId: w,
          channelId: ch,
          platform: 'whatsapp',
          type: 'dm',
          conversationId: cid,
          platformCreatedAt: at(min),
          metadata,
        });
      const img = { attachments: [{ kind: 'image', url: 'https://x/a.jpg' }] };

      const photo = await wa('p', 0, img);
      // The image is older than the latest (attachment-less) item.
      const older = await wa('o', 0, img);
      await wa('o', 1, {});
      const placeholder = await wa('m', 0, {
        mediaPlaceholder: { kind: 'audio' },
      });
      // Has text: left for its next sync.
      const captioned = await wa('c', 0, img);
      // Deleted: soft delete keeps the attachments, but it is no photo.
      const deleted = await wa('d', 0, {
        ...img,
        deletedAt: '2026-12-19T10:00:00.000Z',
      });

      const ids = {
        photo: await seedConv(client, w, ch, 'whatsapp', photo.threadKey!, {
          snippet: null,
        }),
        older: await seedConv(client, w, ch, 'whatsapp', older.threadKey!, {
          snippet: '',
        }),
        placeholder: await seedConv(
          client,
          w,
          ch,
          'whatsapp',
          placeholder.threadKey!,
          { snippet: '  ' },
        ),
        captioned: await seedConv(
          client,
          w,
          ch,
          'whatsapp',
          captioned.threadKey!,
          { snippet: 'look at this' },
        ),
        deleted: await seedConv(client, w, ch, 'whatsapp', deleted.threadKey!, {
          snippet: null,
        }),
      };

      await client.query(FILE_0115);
      const kinds: Record<string, string | null> = {};
      for (const [name, id] of Object.entries(ids)) {
        kinds[name] = (await rowOf(client, id)).last_attachment_kind;
      }
      expect(kinds).toEqual({
        photo: 'image',
        older: null,
        placeholder: 'audio',
        captioned: null,
        deleted: null,
      });
    }));

  it('a second run changes nothing', () =>
    withInboxDb(async (_db, client) => {
      const { workspaceId: w } = await seedWorkspace(client);
      const dc = await seedChannel(client, w, 'discord');
      const guild = await seedItem(client, {
        workspaceId: w,
        channelId: dc,
        platform: 'discord',
        type: 'dm',
        conversationId: 'g',
        platformCreatedAt: at(0),
        metadata: {
          guildId: 'g1',
          attachments: [{ kind: 'file', url: 'https://x/f.pdf' }],
        },
      });
      const id = await seedConv(client, w, dc, 'discord', guild.threadKey!, {
        snippet: null,
      });
      await client.query(FILE_0115);
      const first = await rowOf(client, id);
      expect(first).toMatchObject({
        is_group: true,
        last_attachment_kind: 'file',
      });
      const touched = await client.query(FILE_0115);
      expect(await rowOf(client, id)).toEqual(first);
      // pg returns one result per statement: no UPDATE touched a row.
      const updates = (
        touched as unknown as Array<{ command: string; rowCount: number }>
      ).filter((r) => r.command === 'UPDATE');
      expect(updates.map((r) => r.rowCount)).toEqual([0, 0]);
    }));

  it('new rows default to is_group false and no attachment kind', () =>
    withInboxDb(async (_db, client) => {
      const { workspaceId: w } = await seedWorkspace(client);
      const ch = await seedChannel(client, w, 'facebook');
      const id = await seedConv(client, w, ch, 'facebook', `${ch}:n`);
      expect(await rowOf(client, id)).toMatchObject({
        is_group: false,
        last_attachment_kind: null,
      });
    }));
});
