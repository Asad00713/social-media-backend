import { BadRequestException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { DbType } from '../../drizzle/db';
import { describeDb, withRollbackDb } from '../../planner/testing/rollback-db';
import { seedChannel, seedWorkspace } from '../../inbox/testing/inbox-db';
import { DiscordService, readInboxChannelIds } from './discord.service';

const GUILD_CHANNELS = [
  { id: 'c-general', name: 'general', type: 0 },
  { id: 'c-news', name: 'news', type: 5 },
];

async function discordRow(
  client: PoolClient,
  metadata: unknown,
): Promise<{ id: number; guildId: string }> {
  const { workspaceId } = await seedWorkspace(client);
  const id = await seedChannel(client, workspaceId, 'discord');
  const r = await client.query<{ platform_account_id: string }>(
    `UPDATE social_media_channels SET metadata = $2::jsonb
       WHERE id = $1 RETURNING platform_account_id`,
    [id, JSON.stringify(metadata)],
  );
  return { id, guildId: r.rows[0].platform_account_id };
}

function serviceOn(db: DbType) {
  const svc = new DiscordService(db);
  jest.spyOn(svc, 'listGuildChannels').mockResolvedValue(GUILD_CHANNELS);
  return svc;
}

async function storedMetadata(
  client: PoolClient,
  id: number,
): Promise<Record<string, unknown> | null> {
  const r = await client.query<{ metadata: Record<string, unknown> | null }>(
    `SELECT metadata FROM social_media_channels WHERE id = $1`,
    [id],
  );
  return r.rows[0].metadata;
}

describeDb('DiscordService.saveInboxChannels (database)', () => {
  it('saves the chosen ids and keeps every other metadata key', () =>
    withRollbackDb([], async (db, client) => {
      const row = await discordRow(client, {
        guildIconUrl: 'https://cdn.discordapp.com/icons/g/i.png',
        nested: { keep: true },
      });
      const svc = serviceOn(db);

      await expect(
        svc.saveInboxChannels(row.id, row.guildId, [
          'c-general',
          'c-news',
          'c-general',
        ]),
      ).resolves.toEqual(['c-general', 'c-news']);

      const meta = await storedMetadata(client, row.id);
      expect(meta).toEqual({
        guildIconUrl: 'https://cdn.discordapp.com/icons/g/i.png',
        nested: { keep: true },
        inboxChannelIds: ['c-general', 'c-news'],
      });
      // What the GET reads back.
      expect(readInboxChannelIds(meta)).toEqual(['c-general', 'c-news']);

      // Saving again replaces the list; an empty one clears it.
      await svc.saveInboxChannels(row.id, row.guildId, []);
      expect(await storedMetadata(client, row.id)).toEqual({
        guildIconUrl: 'https://cdn.discordapp.com/icons/g/i.png',
        nested: { keep: true },
        inboxChannelIds: [],
      });
    }));

  it('an id outside the server is a 400 and nothing is written', () =>
    withRollbackDb([], async (db, client) => {
      const row = await discordRow(client, {
        inboxChannelIds: ['c-general'],
        other: 1,
      });
      const svc = serviceOn(db);

      await expect(
        svc.saveInboxChannels(row.id, row.guildId, ['c-news', 'c-elsewhere']),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(await storedMetadata(client, row.id)).toEqual({
        inboxChannelIds: ['c-general'],
        other: 1,
      });
    }));

  it('a row whose metadata is JSON null starts from an empty object', () =>
    withRollbackDb([], async (db, client) => {
      const row = await discordRow(client, null);
      const svc = serviceOn(db);

      await svc.saveInboxChannels(row.id, row.guildId, ['c-general']);

      expect(await storedMetadata(client, row.id)).toEqual({
        inboxChannelIds: ['c-general'],
      });
    }));
});
