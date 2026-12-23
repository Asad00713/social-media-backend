import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../planner/testing/rollback-db';
import type { CampaignPublishingService } from './campaign-publishing.service';
import { CampaignsService } from './campaigns.service';
import type { EvergreenService } from './evergreen.service';

// The service reads the global db: point it at the rolled-back transaction.
const mockHolder: { db: unknown } = { db: null };
jest.mock('../drizzle/db', () => ({
  get db() {
    return mockHolder.db;
  },
}));

const rand = () => Math.random().toString(36).slice(2, 8);

async function seedWorkspace(client: PoolClient) {
  const u = await client.query<{ id: string }>(
    `INSERT INTO users (email) VALUES ($1) RETURNING id`,
    [`u-${rand()}@example.test`],
  );
  const userId = u.rows[0].id;
  const w = await client.query<{ id: string }>(
    `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
    [`w-${rand()}`, userId],
  );
  const channels: string[] = [];
  for (const platform of ['linkedin', 'mastodon']) {
    const c = await client.query<{ id: string }>(
      `INSERT INTO social_media_channels
         (workspace_id, platform, account_type, platform_account_id, account_name, access_token, connected_by_user_id)
       VALUES ($1, $2, 'personal', $3, $3, 'x', $4) RETURNING id`,
      [w.rows[0].id, platform, `${platform}-${rand()}`, userId],
    );
    channels.push(String(c.rows[0].id));
  }
  return { ws: w.rows[0].id, userId, channels };
}

// Thursday to Monday.
const input = {
  name: 'Launch',
  startDate: '2099-10-01',
  endDate: '2099-10-05',
  timezone: 'Asia/Karachi',
  defaultTime: '09:30',
  skipWeekends: false,
};

describeDb('creating a campaign with channels', () => {
  const run = (
    fn: (svc: CampaignsService, client: PoolClient) => Promise<void>,
  ) =>
    withRollbackDb(['0119_campaign_sync.sql'], async (db, client) => {
      mockHolder.db = db;
      await fn(
        new CampaignsService(
          {} as CampaignPublishingService,
          {} as EvergreenService,
        ),
        client,
      );
    });
  const campaignCount = async (client: PoolClient, ws: string) =>
    (
      await client.query(`SELECT 1 FROM campaigns WHERE workspace_id = $1`, [
        ws,
      ])
    ).rowCount;

  it('gives each channel an empty post on every day, at the posting time', () =>
    run(async (svc, client) => {
      const s = await seedWorkspace(client);
      const dto = await svc.createSimple(s.ws, s.userId, {
        ...input,
        channelIds: [...s.channels, s.channels[0]],
      });
      expect([...dto.channelIds].sort()).toEqual([...s.channels].sort());
      expect([...dto.platforms].sort()).toEqual(['linkedin', 'mastodon']);
      const days = Object.keys(dto.slotContent).sort();
      expect(days).toHaveLength(5);
      for (const day of days) {
        const posts = dto.slotContent[day].channelContent;
        expect(Object.keys(posts).sort()).toEqual(
          s.channels.map((id) => `${id}@09:30`).sort(),
        );
        expect(Object.values(posts).map((p) => p.caption)).toEqual(['', '']);
      }
    }));

  it('leaves weekends out when they are skipped', () =>
    run(async (svc, client) => {
      const s = await seedWorkspace(client);
      const dto = await svc.createSimple(s.ws, s.userId, {
        ...input,
        skipWeekends: true,
        channelIds: [s.channels[0]],
      });
      expect(Object.keys(dto.slotContent).sort()).toEqual([
        '2099-10-01',
        '2099-10-02',
        '2099-10-05',
      ]);
    }));

  it('without channels it starts empty, as before', () =>
    run(async (svc, client) => {
      const s = await seedWorkspace(client);
      const dto = await svc.createSimple(s.ws, s.userId, input);
      expect(dto.channelIds).toEqual([]);
      expect(dto.slotContent).toEqual({});
    }));

  it('refuses another workspace’s or a disconnected channel, and creates nothing', () =>
    run(async (svc, client) => {
      const mine = await seedWorkspace(client);
      const other = await seedWorkspace(client);
      await expect(
        svc.createSimple(mine.ws, mine.userId, {
          ...input,
          channelIds: [mine.channels[0], other.channels[0]],
        }),
      ).rejects.toThrow('no longer connected');
      await client.query(
        `UPDATE social_media_channels
            SET connection_status = 'disconnected', disconnected_at = now()
          WHERE id = $1`,
        [mine.channels[1]],
      );
      await expect(
        svc.createSimple(mine.ws, mine.userId, {
          ...input,
          channelIds: [mine.channels[1]],
        }),
      ).rejects.toThrow('no longer connected');
      expect(await campaignCount(client, mine.ws)).toBe(0);
    }));

  it('fills a whole year on many posts, and refuses more than a year', () =>
    run(async (svc, client) => {
      const s = await seedWorkspace(client);
      const dto = await svc.createSimple(s.ws, s.userId, {
        ...input,
        endDate: '2100-09-30',
        channelIds: s.channels,
      });
      expect(Object.keys(dto.slotContent)).toHaveLength(365);
      await expect(
        svc.createSimple(s.ws, s.userId, {
          ...input,
          endDate: '2100-10-02',
          channelIds: s.channels,
        }),
      ).rejects.toThrow('up to a year');
      expect(await campaignCount(client, s.ws)).toBe(1);
    }));
});
