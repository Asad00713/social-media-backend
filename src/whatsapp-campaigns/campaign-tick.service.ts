// The minute's sweep: starts what is due, wakes numbers with people waiting,
// and picks up whatever a crash or a lost webhook left behind.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { errName } from '../inbox/contacts/contact-errors';
import { localDateOf, safeTimeZone } from '../planner/lib/workspace-time';
import { recordEvent } from './campaign-events';
import { CampaignChatsService } from './campaign-chats.service';
import { CampaignNotifyService } from './campaign-notify.service';
import { CampaignRunService } from './campaign-run.service';
import { addDueFollowUps, openFollowUps } from './follow-up.queries';
import { hasOfferEnded } from './lib/readiness';
import { numbersWithWork, settleSilent } from './sender.queries';
import { finishTimes, takeReminders } from './times.queries';

@Injectable()
export class CampaignTickService {
  private readonly logger = new Logger(CampaignTickService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly runs: CampaignRunService,
    private readonly chats: CampaignChatsService,
    private readonly notify: CampaignNotifyService,
  ) {}

  @Cron('0 * * * * *', { name: 'whatsappCampaigns', timeZone: 'UTC' })
  tick(): Promise<void> {
    return this.sweep(new Date());
  }

  /** Each step alone: one that fails must not hold up the others. */
  async sweep(now: Date): Promise<void> {
    await this.step('silent', () => settleSilent(this.db, now));
    await this.step('stopped', () =>
      this.db.execute(sql`
        UPDATE whatsapp_campaign_recipients r
           SET state = 'skipped', reason = 'campaign_stopped', next_try_at = NULL
          FROM campaigns c
         WHERE c.id = r.campaign_id AND c.status = 'completed' AND r.state = 'waiting'`),
    );
    await this.step('numbers', () => this.pauseNumberless(now));
    await this.step('chats', () => this.chats.heal(now));
    await this.step('templates', () => this.noticeAllowed(now));
    await this.step('follow-ups', () => this.addFollowUps(now));
    await this.step('times', () => finishTimes(this.db, now));
    await this.step('finish', () => this.finish(now));
    await this.step('start', () => this.startDue(now));
    await this.step('remind', () => this.remind(now));
    await this.step('plan', () => this.replanLate(now));
    await this.step('ledger', () =>
      this.db.execute(sql`
        DELETE FROM whatsapp_send_ledger
         WHERE sent_at < ${now.toISOString()}::timestamptz - interval '48 hours'`),
    );
    await this.step('wake', async () => {
      for (const id of await numbersWithWork(this.db)) await this.runs.wake(id);
    });
  }

  /** Its number was deleted, so no number's sender would ever look at it. */
  private async pauseNumberless(now: Date): Promise<void> {
    const res = await this.db.execute<{ id: string }>(sql`
      SELECT c.id FROM campaigns c
        JOIN whatsapp_campaigns w ON w.campaign_id = c.id
         AND w.locked_at IS NOT NULL AND w.channel_id IS NULL
       WHERE c.status = 'active'
         AND EXISTS (SELECT 1 FROM whatsapp_campaign_recipients r
                      WHERE r.campaign_id = c.id AND r.state = 'waiting')`);
    for (const { id } of res.rows) {
      await this.runs.pause(id, { reason: 'number' }, now);
    }
  }

  private async addFollowUps(now: Date): Promise<void> {
    for (const id of await openFollowUps(this.db)) {
      await this.step('follow-up', () => addDueFollowUps(this.db, id, now));
    }
  }

  private async startDue(now: Date): Promise<void> {
    const res = await this.db.execute<{ id: string }>(sql`
      SELECT c.id FROM campaigns c
        JOIN whatsapp_campaigns w ON w.campaign_id = c.id
        JOIN workspace ws ON ws.id = c.workspace_id AND ws.deleted_at IS NULL
       WHERE c.status IN ('scheduled', 'active')
         AND CASE WHEN w.send_mode = 'repeat' THEN EXISTS (
               SELECT 1 FROM whatsapp_campaign_runs x
                WHERE x.campaign_id = c.id AND x.started_at IS NULL
                  AND x.skipped_at IS NULL
                  AND x.planned_at <= ${now.toISOString()}::timestamptz)
             ELSE w.locked_at IS NULL
                  AND w.start_at <= ${now.toISOString()}::timestamptz END
       ORDER BY w.start_at`);
    for (const { id } of res.rows) {
      await this.step('start one', () => this.runs.start(id, now));
    }
  }

  /** A repeat goes again tomorrow: there is still time to change it. */
  private async remind(now: Date): Promise<void> {
    for (const r of await takeReminders(this.db, now)) {
      const timeZone = safeTimeZone(r.timeZone);
      await this.notify.tell(r.campaignId, {
        kind: 'next_time',
        at: r.at,
        hasOfferEnded: hasOfferEnded(r.rules, r.at, timeZone),
        timeZone,
        people: r.people,
      });
    }
  }

  private async finish(now: Date): Promise<void> {
    const res = await this.db.execute<{ id: string }>(sql`
      SELECT c.id FROM campaigns c
        JOIN whatsapp_campaigns w ON w.campaign_id = c.id
       WHERE ((c.status = 'active' AND w.locked_at IS NOT NULL)
           OR (c.status = 'scheduled' AND w.send_mode = 'repeat'))
         AND NOT EXISTS (SELECT 1 FROM whatsapp_campaign_recipients r
                          WHERE r.campaign_id = c.id AND r.state = 'waiting')`);
    for (const { id } of res.rows) await this.runs.finish(id, now);
  }

  /** People whose planned day is over: the limit or the quiet hours held them. */
  private async replanLate(now: Date): Promise<void> {
    const res = await this.db.execute<{
      id: string;
      workspace_id: string;
      timezone: string | null;
      first_day: string | null;
    }>(sql`
      SELECT c.id, c.workspace_id, ws.timezone,
             CASE WHEN bool_and(r.planned_on IS NOT NULL)
                  THEN min(r.planned_on)::text END AS first_day
        FROM campaigns c
        JOIN whatsapp_campaigns w ON w.campaign_id = c.id AND w.locked_at IS NOT NULL
        JOIN workspace ws ON ws.id = c.workspace_id AND ws.deleted_at IS NULL
        JOIN whatsapp_campaign_recipients r ON r.campaign_id = c.id AND r.state = 'waiting'
       WHERE c.status = 'active'
       GROUP BY c.id, ws.timezone`);
    for (const c of res.rows) {
      // Not in SQL: one workspace with an unknown zone would stop them all.
      const today = localDateOf(now, safeTimeZone(c.timezone));
      if (c.first_day !== null && c.first_day >= today) continue;
      await this.step('plan one', () =>
        this.runs.replan(c.workspace_id, c.id, now),
      );
    }
  }

  /** Meta allows a paused message again: say so once, the user continues. */
  private async noticeAllowed(now: Date): Promise<void> {
    const res = await this.db.execute<{ id: string }>(sql`
      UPDATE whatsapp_campaigns w SET allowed_again_at = ${now.toISOString()}::timestamptz
        FROM campaigns c, whatsapp_campaign_messages m, whatsapp_message_templates t
       WHERE c.id = w.campaign_id AND c.status = 'paused'
         AND m.campaign_id = w.campaign_id AND t.id = m.template_id
         AND w.pause_reason IN ('template_paused', 'template_disabled')
         AND w.allowed_again_at IS NULL AND t.status = 'APPROVED'
         AND m.id = coalesce(w.pause_message_id, (
           SELECT f.id FROM whatsapp_campaign_messages f
            WHERE f.campaign_id = w.campaign_id ORDER BY f.position LIMIT 1))
      RETURNING w.campaign_id AS id`);
    for (const { id } of res.rows) {
      await recordEvent(this.db, id, 'allowed_again');
      await this.notify.tell(id, { kind: 'allowed_again' });
    }
  }

  private async step(name: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.logger.error(`Campaign sweep "${name}" failed (${errName(err)})`);
    }
  }
}
