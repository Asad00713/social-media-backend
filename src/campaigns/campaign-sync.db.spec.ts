import { BadRequestException, ConflictException } from '@nestjs/common';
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

const MIGRATION = '0119_campaign_sync.sql';
const ACTOR = 'actor';
const rand = () => Math.random().toString(36).slice(2, 8);
const DAYS = ['2099-10-05', '2099-10-06', '2099-10-07', '2099-10-08'];

async function seed(client: PoolClient, status = 'draft') {
  const u = await client.query<{ id: string }>(
    `INSERT INTO users (email) VALUES ($1) RETURNING id`,
    [`u-${rand()}@example.test`],
  );
  const w = await client.query<{ id: string }>(
    `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
    [`w-${rand()}`, u.rows[0].id],
  );
  const workspaceId = w.rows[0].id;
  const channels: string[] = [];
  for (const platform of ['facebook', 'instagram']) {
    const c = await client.query<{ id: string }>(
      `INSERT INTO social_media_channels
         (workspace_id, platform, account_type, platform_account_id, account_name, access_token, connected_by_user_id)
       VALUES ($1, $2, 'personal', $3, $3, 'x', $4) RETURNING id`,
      [workspaceId, platform, `${platform}-${rand()}`, u.rows[0].id],
    );
    channels.push(String(c.rows[0].id));
  }
  const c = await client.query<{ id: string }>(
    `INSERT INTO campaigns (workspace_id, created_by_id, name, type, status, schedule)
     VALUES ($1, $2, 'c', 'bulk', $3, $4::jsonb) RETURNING id`,
    [
      workspaceId,
      u.rows[0].id,
      status,
      JSON.stringify({
        type: 'bulk',
        startDate: DAYS[0],
        endDate: DAYS[3],
        defaultTime: '09:00',
        timezone: 'UTC',
        blackoutDates: [],
        skipWeekends: false,
      }),
    ],
  );
  return {
    ws: workspaceId,
    id: c.rows[0].id,
    fb: channels[0],
    ig: channels[1],
  };
}

describeDb('campaign sync', () => {
  const run = (
    fn: (
      svc: CampaignsService,
      client: PoolClient,
      queue: { cancelSlotJob: jest.Mock; materializeAndEnqueue: jest.Mock },
    ) => Promise<void>,
  ) =>
    withRollbackDb([MIGRATION], async (db, client) => {
      mockHolder.db = db;
      const queue = {
        cancelSlotJob: jest.fn(),
        materializeAndEnqueue: jest.fn(() =>
          Promise.resolve({
            postId: '00000000-0000-4000-8000-000000000001',
            jobId: 'job',
          }),
        ),
      };
      await fn(
        new CampaignsService(
          queue as unknown as CampaignPublishingService,
          {} as EvergreenService,
        ),
        client,
        queue,
      );
    });

  type Dto = Awaited<ReturnType<CampaignsService['getOne']>>;
  const captions = (dto: Dto, channelId: string) =>
    DAYS.map(
      (d) =>
        Object.entries(dto.slotContent[d]?.channelContent ?? {}).find(([k]) =>
          k.startsWith(`${channelId}@`),
        )?.[1].caption ?? null,
    );
  const write = async (
    svc: CampaignsService,
    c: { ws: string; id: string },
    channelId: string,
    day: number,
    caption: string,
  ) => {
    await svc.addEvent(c.ws, c.id, { date: DAYS[day], channelId });
    return svc.updateEvent(
      c.ws,
      c.id,
      { date: DAYS[day], channelId, patch: { caption } },
      ACTOR,
    );
  };

  it('starts off, and an old campaign reads as off', () =>
    run(async (svc, client) => {
      const c = await seed(client);
      expect((await svc.getOne(c.ws, c.id)).sync).toEqual({
        mode: 'off',
        channelIds: [],
      });
    }));

  it('repeats one channel, carries edits, and lets one day go its own way and back', () =>
    run(async (svc, client) => {
      const c = await seed(client);
      await write(svc, c, c.fb, 1, 'Hello');
      await write(svc, c, c.ig, 0, 'Mine');

      let dto = await svc.setSync(c.ws, c.id, {
        mode: 'channels',
        channelIds: [c.fb, '999'],
      });
      expect(dto.sync).toEqual({ mode: 'channels', channelIds: [c.fb] });
      expect(captions(dto, c.fb)).toEqual(['Hello', 'Hello', 'Hello', 'Hello']);
      expect(captions(dto, c.ig)).toEqual(['Mine', null, null, null]);

      const edit = (day: number, caption: string) =>
        svc.updateEvent(
          c.ws,
          c.id,
          // The whole slot back as its patch, as the composer sends it.
          {
            date: DAYS[day],
            channelId: c.fb,
            patch: { caption, sync: 'shared', time: '09:00' } as never,
          },
          ACTOR,
        );
      dto = await edit(2, 'Better');
      expect(captions(dto, c.fb)).toEqual([
        'Better',
        'Better',
        'Better',
        'Better',
      ]);
      const raw = await client.query(
        `SELECT 1 FROM campaign_slot_content WHERE campaign_id = $1 AND (content ? 'sync' OR content ? 'time')`,
        [c.id],
      );
      expect(raw.rowCount).toBe(0);

      const target = { date: DAYS[2], channelId: c.fb };
      await svc.setEventOwn(c.ws, c.id, { ...target, own: true }, ACTOR);
      await edit(2, 'Only day 3');
      dto = await edit(0, 'Everyone else');
      expect(captions(dto, c.fb)).toEqual([
        'Everyone else',
        'Everyone else',
        'Only day 3',
        'Everyone else',
      ]);
      expect(
        dto.slotContent[DAYS[2]].channelContent[`${c.fb}@09:00`].sync,
      ).toBe('own');

      dto = await svc.setEventOwn(c.ws, c.id, { ...target, own: false }, ACTOR);
      expect(new Set(captions(dto, c.fb))).toEqual(new Set(['Everyone else']));
    }));

  it('writes nothing when the days differ, until one is chosen', () =>
    run(async (svc, client) => {
      const c = await seed(client);
      await write(svc, c, c.fb, 0, 'One');
      await write(svc, c, c.fb, 1, 'Two');
      const ask = { mode: 'channels' as const, channelIds: [c.fb] };

      const err = await svc.setSync(c.ws, c.id, ask).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: 'CAMPAIGN_SYNC_CONFLICT',
        conflict: { channelId: c.fb, emptyDays: 2 },
      });
      const before = await svc.getOne(c.ws, c.id);
      expect(before.sync.mode).toBe('off');
      expect(captions(before, c.fb)).toEqual(['One', 'Two', null, null]);

      const dto = await svc.setSync(c.ws, c.id, {
        ...ask,
        source: { date: DAYS[1], channelId: c.fb },
        keepWritten: true,
      });
      expect(captions(dto, c.fb)).toEqual(['One', 'Two', 'Two', 'Two']);
    }));

  it('whole campaign: a channel added later joins on every day; leaving drops it', () =>
    run(async (svc, client) => {
      const c = await seed(client);
      await write(svc, c, c.fb, 0, 'Hello');
      await svc.setSync(c.ws, c.id, { mode: 'all' });
      const dto = await svc.addEvent(c.ws, c.id, {
        date: DAYS[1],
        channelId: c.ig,
        postType: 'image',
      });
      expect(captions(dto, c.ig)).toEqual(['Hello', 'Hello', 'Hello', 'Hello']);
      expect(
        dto.slotContent[DAYS[3]].channelContent[`${c.ig}@09:00`].postType,
      ).toBe('image');

      const copy = await svc.duplicate(
        c.ws,
        (
          await client.query<{ created_by_id: string }>(
            `SELECT created_by_id FROM campaigns WHERE id = $1`,
            [c.id],
          )
        ).rows[0].created_by_id,
        c.id,
      );
      expect(copy.sync.mode).toBe('all');

      await svc.setSync(c.ws, c.id, { mode: 'channels', channelIds: [c.ig] });
      for (const date of DAYS) {
        await svc.removeEvent(c.ws, c.id, { date, channelId: c.ig });
      }
      expect((await svc.getOne(c.ws, c.id)).sync.mode).toBe('off');
    }));

  it('launched: an edit re-queues every post still to come, and sync cannot change', () =>
    run(async (svc, client, queue) => {
      const c = await seed(client);
      await write(svc, c, c.fb, 0, 'Hello');
      await svc.setSync(c.ws, c.id, { mode: 'channels', channelIds: [c.fb] });
      await client.query(
        `UPDATE campaigns SET status = 'active' WHERE id = $1`,
        [c.id],
      );
      await client.query(
        `UPDATE campaign_slot_content
         SET slot_status = CASE WHEN date = $2 THEN 'published' ELSE 'scheduled' END, job_id = 'j-' || date
         WHERE campaign_id = $1`,
        [c.id, DAYS[0]],
      );

      const dto = await svc.updateEvent(
        c.ws,
        c.id,
        { date: DAYS[1], channelId: c.fb, patch: { caption: 'New' } },
        ACTOR,
      );
      expect(captions(dto, c.fb)).toEqual(['Hello', 'New', 'New', 'New']);
      expect(queue.cancelSlotJob).toHaveBeenCalledTimes(3);
      expect(queue.materializeAndEnqueue).toHaveBeenCalledTimes(3);

      await expect(
        svc.setSync(c.ws, c.id, { mode: 'all' }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect((await svc.setSync(c.ws, c.id, { mode: 'off' })).sync.mode).toBe(
        'off',
      );
    }));

  it('refuses a campaign that is not simple', () =>
    run(async (svc, client) => {
      const c = await seed(client);
      await client.query(`UPDATE campaigns SET type = 'drip' WHERE id = $1`, [
        c.id,
      ]);
      await expect(
        svc.setSync(c.ws, c.id, { mode: 'all' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    }));
});
