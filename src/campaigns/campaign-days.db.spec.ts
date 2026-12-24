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

/** A two-channel draft, Thursday to Monday at 09:30. */
async function seed(svc: CampaignsService, client: PoolClient) {
  const u = await client.query<{ id: string }>(
    `INSERT INTO users (email) VALUES ($1) RETURNING id`,
    [`u-${rand()}@example.test`],
  );
  const userId = u.rows[0].id;
  const w = await client.query<{ id: string }>(
    `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
    [`w-${rand()}`, userId],
  );
  const ws = w.rows[0].id;
  const channels: string[] = [];
  for (const platform of ['linkedin', 'mastodon']) {
    const c = await client.query<{ id: string }>(
      `INSERT INTO social_media_channels
         (workspace_id, platform, account_type, platform_account_id, account_name, access_token, connected_by_user_id)
       VALUES ($1, $2, 'personal', $3, $3, 'x', $4) RETURNING id`,
      [ws, platform, `${platform}-${rand()}`, userId],
    );
    channels.push(String(c.rows[0].id));
  }
  const campaign = await svc.createSimple(ws, userId, {
    name: 'Launch',
    startDate: '2099-10-01',
    endDate: '2099-10-05',
    timezone: 'Asia/Karachi',
    defaultTime: '09:30',
    skipWeekends: false,
    channelIds: channels,
  });
  const write = (date: string, caption: string) =>
    svc.updateEvent(
      ws,
      campaign.id,
      { date, channelId: channels[0], patch: { caption } },
      userId,
    );
  return { ws, userId, channels, id: campaign.id, write };
}

describeDb('the days of a simple campaign', () => {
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

  it('a day added after the end becomes part of the campaign, with its channels', () =>
    run(async (svc, client) => {
      const s = await seed(svc, client);
      const dto = await svc.addDay(s.ws, s.id, '2099-10-06');
      expect(dto.schedule).toMatchObject({ endDate: '2099-10-06' });
      expect(
        Object.keys(dto.slotContent['2099-10-06'].channelContent).sort(),
      ).toEqual(s.channels.map((id) => `${id}@09:30`).sort());
    }));

  it('removing the last day pulls the end in; removing a middle one skips it', () =>
    run(async (svc, client) => {
      const s = await seed(svc, client);
      await svc.removeDay(s.ws, s.id, '2099-10-05');
      const dto = await svc.removeDay(s.ws, s.id, '2099-10-02');
      expect(dto.schedule).toMatchObject({
        startDate: '2099-10-01',
        endDate: '2099-10-04',
        blackoutDates: ['2099-10-02'],
      });
      expect(Object.keys(dto.slotContent).sort()).toEqual([
        '2099-10-01',
        '2099-10-03',
        '2099-10-04',
      ]);
    }));

  it('a launched campaign keeps its days', () =>
    run(async (svc, client) => {
      const s = await seed(svc, client);
      await client.query(
        `UPDATE campaigns SET status = 'active' WHERE id = $1`,
        [s.id],
      );
      await expect(svc.removeDay(s.ws, s.id, '2099-10-05')).rejects.toThrow(
        'Pause the campaign',
      );
      await expect(svc.addDay(s.ws, s.id, '2099-10-06')).rejects.toThrow(
        'Pause the campaign',
      );
      await expect(
        svc.update(s.ws, s.id, { scheduleDefaultTime: '11:00' }),
      ).rejects.toThrow('Pause the campaign');
    }));

  it('duplicates a day’s posts onto a new day', () =>
    run(async (svc, client) => {
      const s = await seed(svc, client);
      await s.write('2099-10-01', 'Hello');
      const dto = await svc.duplicateDay(
        s.ws,
        s.id,
        '2099-10-01',
        '2099-10-06',
      );
      const copy = dto.slotContent['2099-10-06'].channelContent;
      expect(copy[`${s.channels[0]}@09:30`].caption).toBe('Hello');
      expect(Object.keys(copy)).toHaveLength(2);
      await expect(
        svc.duplicateDay(s.ws, s.id, '2099-10-01', '2099-10-02'),
      ).rejects.toThrow('already has posts');
    }));

  it('moves the posts with the campaign’s time, except one with its own', () =>
    run(async (svc, client) => {
      const s = await seed(svc, client);
      await svc.updateEvent(
        s.ws,
        s.id,
        {
          date: '2099-10-01',
          channelId: s.channels[0],
          patch: {},
          newTime: '18:00',
        },
        s.userId,
      );
      const dto = await svc.update(s.ws, s.id, {
        scheduleDefaultTime: '11:00',
      });
      expect(
        Object.keys(dto.slotContent['2099-10-01'].channelContent).sort(),
      ).toEqual([`${s.channels[0]}@18:00`, `${s.channels[1]}@11:00`].sort());
    }));

  it('new dates drop empty days, and refuse to drop a written one', () =>
    run(async (svc, client) => {
      const s = await seed(svc, client);
      await s.write('2099-10-05', 'Hello');
      await expect(
        svc.update(s.ws, s.id, { endDate: '2099-10-04' }),
      ).rejects.toThrow('has a post');
      const dto = await svc.update(s.ws, s.id, {
        startDate: '2099-10-03',
        endDate: '2099-10-07',
      });
      expect(Object.keys(dto.slotContent).sort()).toEqual([
        '2099-10-03',
        '2099-10-04',
        '2099-10-05',
        '2099-10-06',
        '2099-10-07',
      ]);
    }));
});
