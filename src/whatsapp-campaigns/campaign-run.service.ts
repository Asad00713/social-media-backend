// The life of a campaign after launch, whoever moves it: its list is made at
// the first message, it pauses with a reason, and it finishes. Every change of
// state is one conditional statement, so a repeated call changes nothing.

import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { campaigns } from '../drizzle/schema/campaigns.schema';
import {
  whatsappCampaignRuns,
  whatsappCampaigns,
  type PauseReason,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import { errName } from '../inbox/contacts/contact-errors';
import { loadWorkspaceTimezone } from '../planner/lib/workspace-time';
import { QUEUES } from '../queue/queue.module';
import { CampaignAudienceService } from './campaign-audience.service';
import { noteTold, recordEvent } from './campaign-events';
import { CampaignNotifyService } from './campaign-notify.service';
import { loadCampaign } from './campaign.repository';
import { hasOutgrown, readyProblems, templateStateOf } from './lib/readiness';
import { loadCounts } from './report.queries';
import {
  insertPeople,
  markFinished,
  markPaused,
  planWaiting,
} from './run.queries';

export interface SendJob {
  channelId: number;
}

@Injectable()
export class CampaignRunService {
  private readonly logger = new Logger(CampaignRunService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly audience: CampaignAudienceService,
    private readonly notify: CampaignNotifyService,
    @InjectQueue(QUEUES.WHATSAPP_CAMPAIGN) private readonly queue: Queue,
  ) {}

  /** One job per number, so a number has one sender. */
  async wake(channelId: number): Promise<void> {
    const job: SendJob = { channelId };
    try {
      await this.queue.add('send', job, {
        jobId: `send-${channelId}`,
        // The minute's sweep starts it again; a retry here would only race it.
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
      });
    } catch (err) {
      this.logger.warn(
        `Number ${channelId} could not be woken (${errName(err)})`,
      );
    }
  }

  /**
   * Makes the list and opens the campaign. `waiting`: Meta is still reading
   * the message, the next sweep asks again.
   */
  async start(
    id: string,
    now: Date = new Date(),
  ): Promise<'started' | 'waiting' | 'paused' | 'skipped'> {
    const result = await this.db.transaction(async (tx) => {
      const locked = await tx.execute<{ workspace_id: string }>(sql`
        SELECT workspace_id FROM campaigns
         WHERE id = ${id}::uuid AND status IN ('scheduled', 'active')
           FOR UPDATE SKIP LOCKED`);
      const workspaceId = locked.rows[0]?.workspace_id;
      if (!workspaceId) return { is: 'skipped' as const };
      const loaded = await this.audience.load(tx, workspaceId, id);
      const { wa, audience, template, rules, messageId } = loaded;
      if (wa.lockedAt !== null) return { is: 'skipped' as const };
      const timeZone = await loadWorkspaceTimezone(tx, workspaceId);
      const people = audience.getting.flatMap((p) =>
        p.phone
          ? [{ contactId: p.contactId, phone: p.phone, name: p.name }]
          : [],
      );
      const problems = readyProblems(
        {
          channelId: wa.channelId,
          template,
          rules,
          people: people.length,
          timeZone,
        },
        now,
      );
      if (problems.length > 0 || wa.channelId === null || !messageId) {
        await markPaused(tx, id, { reason: 'not_ready' }, now);
        await recordEvent(tx, id, 'paused', { reason: 'not_ready', problems });
        return { is: 'paused' as const, reason: 'not_ready' as const };
      }
      if (hasOutgrown(people.length, wa.plannedPeople)) {
        const reason = 'more_people' as const;
        await markPaused(tx, id, { reason }, now);
        await recordEvent(tx, id, 'paused', { reason, people: people.length });
        return { is: 'paused' as const, reason };
      }
      if (templateStateOf(template) === 'review') {
        return { is: 'waiting' as const };
      }
      const [run] = await tx
        .insert(whatsappCampaignRuns)
        .values({ campaignId: id, number: 1, plannedAt: now, startedAt: now })
        .returning({ id: whatsappCampaignRuns.id });
      await insertPeople(tx, {
        workspaceId,
        campaignId: id,
        channelId: wa.channelId,
        runId: run.id,
        messageId,
        people,
      });
      await tx
        .update(whatsappCampaigns)
        .set({ lockedAt: now, plannedPeople: people.length, updatedAt: now })
        .where(eq(whatsappCampaigns.campaignId, id));
      await tx
        .update(campaigns)
        .set({ status: 'active', updatedAt: now })
        .where(eq(campaigns.id, id));
      await planWaiting(tx, loaded, timeZone, now);
      await recordEvent(tx, id, 'started', {
        people: people.length,
        leftOut: audience.summary.leftOut,
      });
      return { is: 'started' as const, channelId: wa.channelId };
    });
    if (result.is === 'started') await this.wake(result.channelId);
    if (result.is === 'paused') {
      await this.notify.tell(id, { kind: 'paused', reason: result.reason });
    }
    return result.is;
  }

  /** Pauses for a reason of Meta's or ours; a user's own pause is elsewhere. */
  async pause(
    id: string,
    i: {
      reason: Exclude<PauseReason, 'user'>;
      code?: number | null;
      until?: Date | null;
    },
    now: Date = new Date(),
  ): Promise<void> {
    if (
      i.code &&
      (i.reason === 'template_paused' || i.reason === 'template_disabled')
    ) {
      // Meta's own notice may come later or never. Until our copy says so too,
      // the sweep would announce that the message is allowed again.
      await this.db.execute(sql`
        UPDATE whatsapp_message_templates t
           SET status = ${i.reason === 'template_paused' ? 'PAUSED' : 'DISABLED'}, updated_at = now()
          FROM whatsapp_campaign_messages m
         WHERE m.campaign_id = ${id}::uuid AND t.id = m.template_id AND t.status = 'APPROVED'`);
    }
    if (!(await markPaused(this.db, id, i, now))) return;
    const counts = (await loadCounts(this.db, [id])).get(id);
    const eventId = await recordEvent(this.db, id, 'paused', {
      reason: i.reason,
      waiting: counts?.waiting ?? 0,
      ...(i.code ? { code: i.code } : {}),
      ...(i.until ? { until: i.until.toISOString() } : {}),
    });
    const told = await this.notify.tell(id, {
      kind: 'paused',
      reason: i.reason,
    });
    await noteTold(this.db, eventId, told);
  }

  async finish(id: string, now: Date = new Date()): Promise<boolean> {
    const done = await markFinished(this.db, id, now);
    if (!done) return false;
    await recordEvent(this.db, id, 'finished', done);
    await this.notify.tell(id, { kind: 'finished', people: done.people });
    return true;
  }

  async replan(
    workspaceId: string,
    id: string,
    now: Date = new Date(),
  ): Promise<void> {
    const [row, timeZone] = await Promise.all([
      loadCampaign(this.db, workspaceId, id),
      loadWorkspaceTimezone(this.db, workspaceId),
    ]);
    await planWaiting(this.db, row, timeZone, now);
  }
}
