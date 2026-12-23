import { NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { InsightsChannelsRepository } from '../../insights/insights-channels.repository';
import { describeDb, withRollbackDb } from '../../planner/testing/rollback-db';
import { PostPerformanceRepository } from '../../post-performance/post-performance.repository';
import { CampaignAnalyticsService } from './campaign-analytics.service';

const NOW = new Date('2026-10-17T12:00:00Z');
const START = '2026-10-10';

interface Ws {
  userId: string;
  workspaceId: string;
}

const rand = () => Math.random().toString(36).slice(2, 8);

async function workspace(client: PoolClient): Promise<Ws> {
  const u = await client.query<{ id: string }>(
    `INSERT INTO users (email, name) VALUES ($1, 'Asad') RETURNING id`,
    [`u-${rand()}@example.test`],
  );
  const w = await client.query<{ id: string }>(
    `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
    [`w-${rand()}`, u.rows[0].id],
  );
  return { userId: u.rows[0].id, workspaceId: w.rows[0].id };
}

async function channel(client: PoolClient, w: Ws, platform: string) {
  const r = await client.query<{ id: string }>(
    `INSERT INTO social_media_channels
       (workspace_id, platform, account_type, platform_account_id, account_name, access_token, connected_by_user_id)
     VALUES ($1, $2, 'personal', $3, $3, 'x', $4) RETURNING id`,
    [w.workspaceId, platform, `${platform}-${rand()}`, w.userId],
  );
  return Number(r.rows[0].id);
}

async function post(
  client: PoolClient,
  w: Ws,
  channelId: number,
  day: string,
  reach: number,
) {
  const r = await client.query<{ id: string }>(
    `INSERT INTO posts (workspace_id, created_by_id, status, content, published_at, targets)
     VALUES ($1, $2, 'published', 'x', $3::timestamptz, $4::jsonb) RETURNING id`,
    [
      w.workspaceId,
      w.userId,
      `${day}T09:00:00Z`,
      JSON.stringify([
        { channelId: String(channelId), platform: 'x', status: 'published' },
      ]),
    ],
  );
  const id = r.rows[0].id;
  await client.query(
    `INSERT INTO post_metric_snapshots
       (post_id, channel_id, snapshot_at, age_bucket, likes_count, impressions_count, reach_count, fetched_at, sync_status)
     VALUES ($1, $2, $3::timestamptz, '1d', 10, 200, $4, $3::timestamptz, 'ok')`,
    [id, channelId, `${day}T20:00:00Z`, reach],
  );
  return id;
}

async function campaign(client: PoolClient, w: Ws, type = 'bulk') {
  const schedule = {
    type,
    startDate: START,
    endDate: '2026-10-19',
    defaultTime: '09:00',
    timezone: 'UTC',
    blackoutDates: [],
    skipWeekends: false,
  };
  const r = await client.query<{ id: string }>(
    `INSERT INTO campaigns (workspace_id, created_by_id, name, type, status, schedule)
     VALUES ($1, $2, 'c', $3, 'active', $4::jsonb) RETURNING id`,
    [w.workspaceId, w.userId, type, JSON.stringify(schedule)],
  );
  return r.rows[0].id;
}

async function slot(
  client: PoolClient,
  campaignId: string,
  channelId: number,
  date: string,
  status: string,
  postId: string | null,
) {
  await client.query(
    `INSERT INTO campaign_slot_content (campaign_id, date, channel_id, time, content, slot_status, post_id)
     VALUES ($1, $2, $3, '09:00', '{}'::jsonb, $4, $5)`,
    [campaignId, date, String(channelId), status, postId],
  );
}

async function gain(
  client: PoolClient,
  channelId: number,
  date: string,
  gained: number,
) {
  await client.query(
    `INSERT INTO channel_analytics_daily (channel_id, date, followers_gained, computed_at)
     VALUES ($1, $2, $3, now())`,
    [channelId, date, gained],
  );
}

/** Two channels, 5 earlier posts on the first, 2 campaign posts out, 1 failed, 1 to come. */
async function seed(client: PoolClient) {
  const w = await workspace(client);
  const ig = await channel(client, w, 'instagram');
  const fb = await channel(client, w, 'facebook');
  const unused = await channel(client, w, 'threads');
  for (let d = 1; d <= 5; d++) {
    await post(client, w, ig, `2026-10-0${d}`, 100);
  }
  const id = await campaign(client, w);
  await slot(
    client,
    id,
    ig,
    '2026-10-10',
    'published',
    await post(client, w, ig, '2026-10-10', 150),
  );
  await slot(
    client,
    id,
    fb,
    '2026-10-10',
    'published',
    await post(client, w, fb, '2026-10-10', 40),
  );
  await slot(client, id, ig, '2026-10-11', 'failed', null);
  await slot(client, id, ig, '2026-10-19', 'scheduled', null);
  await gain(client, ig, '2026-10-09', 50);
  await gain(client, ig, '2026-10-10', 3);
  await gain(client, fb, '2026-10-12', 4);
  await gain(client, unused, '2026-10-12', 99);
  return { w, id, ig, fb };
}

describeDb('CampaignAnalyticsService', () => {
  const run = (
    fn: (svc: CampaignAnalyticsService, client: PoolClient) => Promise<void>,
  ) =>
    withRollbackDb([], (db, client) =>
      fn(
        new CampaignAnalyticsService(
          db,
          new PostPerformanceRepository(db),
          new InsightsChannelsRepository(db),
        ),
        client,
      ),
    );

  it('returns the posts that are out, their channels and the follower days', () =>
    run(async (svc, client) => {
      const { w, id, ig, fb } = await seed(client);
      const dto = await svc.forCampaign(w.workspaceId, id, NOW);

      expect(dto.today).toBe('2026-10-17');
      expect(dto.createdBy?.name).toBe('Asad');
      expect(
        dto.posts.map((p) => [p.channelId, p.date, p.reach]).sort(),
      ).toEqual(
        [
          [String(fb), '2026-10-10', 40],
          [String(ig), '2026-10-10', 150],
        ].sort(),
      );
      expect(dto.channels.map((c) => c.channelId).sort()).toEqual(
        [String(ig), String(fb)].sort(),
      );
      const igChannel = dto.channels.find((c) => c.channelId === String(ig));
      expect(igChannel?.average.reach).toBe(100);
      // From the first day on: the 50 of the day before is not the campaign's.
      expect(dto.followers).toEqual(
        expect.arrayContaining([
          { channelId: String(ig), date: '2026-10-10', gained: 3 },
          { channelId: String(fb), date: '2026-10-12', gained: 4 },
        ]),
      );
      expect(dto.followers).toHaveLength(2);
    }));

  it("another workspace's campaign is not found", () =>
    run(async (svc, client) => {
      const { id } = await seed(client);
      const other = await workspace(client);
      await expect(
        svc.forCampaign(other.workspaceId, id, NOW),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(await svc.summaries(other.workspaceId, NOW)).toEqual([]);
    }));

  it('sums each campaign for the list', () =>
    run(async (svc, client) => {
      const { w, id } = await seed(client);
      const empty = await campaign(client, w);
      const rows = await svc.summaries(w.workspaceId, NOW);
      expect(rows.map((r) => r.campaignId)).not.toContain(empty);
      expect(rows).toEqual([
        {
          campaignId: id,
          reach: 190,
          // Instagram's 150 against its 100; Facebook has no average yet.
          reachDeltaPct: 50,
          engagementRate: 5,
          followersGained: 7,
        },
      ]);
    }));
});
