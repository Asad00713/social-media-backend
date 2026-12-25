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
  whatsappCampaignMessages,
  whatsappCampaignRuns,
  whatsappCampaigns,
  type PauseReason,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import { errName } from '../inbox/contacts/contact-errors';
import { loadWorkspaceTimezone } from '../planner/lib/workspace-time';
import { QUEUES } from '../queue/queue.module';
import type { Tx } from './audience.queries';
import {
  CampaignAudienceService,
  type LoadedAudience,
} from './campaign-audience.service';
import { noteTold, recordEvent } from './campaign-events';
import {
  CampaignNotifyService,
  type CampaignNews,
} from './campaign-notify.service';
import { loadCampaign } from './campaign.repository';
import {
  hasOutgrown,
  readyMessages,
  readyProblems,
  templateStateOf,
  type ReadyInput,
} from './lib/readiness';
import { loadCounts } from './report.queries';
import {
  insertPeople,
  markFinished,
  markPaused,
  planWaiting,
  skipWaiting,
  type ListPerson,
  type PauseInput,
} from './run.queries';
import { planNextTime, skipTime, type ComingTime } from './times.queries';

export interface SendJob {
  channelId: number;
}

type Started =
  | { is: 'started'; channelId: number }
  | { is: 'waiting' }
  | { is: 'paused'; reason: 'not_ready' | 'more_people' }
  | { is: 'skipped' };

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
   * Makes the list and opens the campaign, or one time of a repeat. `waiting`:
   * Meta is still reading the message, the next sweep asks again.
   */
  async start(id: string, now: Date = new Date()): Promise<Started['is']> {
    const news: CampaignNews[] = [];
    const result = await this.db.transaction(async (tx): Promise<Started> => {
      const locked = await tx.execute<{ workspace_id: string }>(sql`
        SELECT workspace_id FROM campaigns
         WHERE id = ${id}::uuid AND status IN ('scheduled', 'active')
           FOR UPDATE SKIP LOCKED`);
      const workspaceId = locked.rows[0]?.workspace_id;
      if (!workspaceId) return { is: 'skipped' };
      const loaded = await this.audience.load(tx, workspaceId, id);
      const { wa, audience, template, messageId } = loaded;
      const timeZone = await loadWorkspaceTimezone(tx, workspaceId);
      const isRepeat = wa.sendMode === 'repeat';
      let time: ComingTime | null = null;
      if (isRepeat) {
        const planned = await planNextTime(tx, wa, timeZone, now);
        time = planned.next;
        if (planned.missed) {
          const at = planned.missed;
          news.push({ kind: 'skipped_time', reason: 'missed', at, timeZone });
        }
        if (!time || time.plannedAt > now) return { is: 'skipped' };
      } else if (wa.lockedAt !== null) return { is: 'skipped' };

      const people = audience.getting.flatMap((p) =>
        p.phone
          ? [{ contactId: p.contactId, phone: p.phone, name: p.name }]
          : [],
      );
      const problems = readyProblems(
        {
          channelId: wa.channelId,
          messages: messagesOf(loaded, time),
          people: people.length,
          timeZone,
        },
        now,
      );
      if (time && problems.length === 1 && problems[0] === 'people') {
        // Everyone was left out this time; the next may be different.
        const reason = 'nobody' as const;
        const at = time.plannedAt;
        await skipTime(tx, time.id, reason, now);
        await recordEvent(tx, id, 'time_skipped', {
          reason,
          at: at.toISOString(),
        });
        await planNextTime(tx, wa, timeZone, now);
        news.push({ kind: 'skipped_time', reason, at, timeZone });
        return { is: 'skipped' };
      }
      if (problems.length > 0 || wa.channelId === null || !messageId) {
        const reason = 'not_ready' as const;
        await markPaused(tx, id, { reason }, now);
        await recordEvent(tx, id, 'paused', { reason, problems });
        return { is: 'paused', reason };
      }
      if (hasOutgrown(people.length, wa.plannedPeople)) {
        const reason = 'more_people' as const;
        await markPaused(tx, id, { reason }, now);
        await recordEvent(tx, id, 'paused', { reason, people: people.length });
        return { is: 'paused', reason };
      }
      if (templateStateOf(template) === 'review') return { is: 'waiting' };

      const runId = await this.openRun(tx, loaded, time, now);
      await insertPeople(tx, {
        workspaceId,
        campaignId: id,
        channelId: wa.channelId,
        runId,
        messageId,
        people,
      });
      await this.open(tx, loaded, people, timeZone, now);
      if (time) await planNextTime(tx, wa, timeZone, now);
      await recordEvent(tx, id, 'started', {
        people: people.length,
        leftOut: audience.summary.leftOut,
        ...(time ? { number: time.number } : {}),
      });
      return { is: 'started', channelId: wa.channelId };
    });
    if (result.is === 'started') await this.wake(result.channelId);
    if (result.is === 'paused') {
      news.push({ kind: 'paused', reason: result.reason });
    }
    for (const n of news) await this.notify.tell(id, n);
    return result.is;
  }

  /** The row of this time: a new one, or the planned one of a repeat. */
  private async openRun(
    tx: Tx,
    { campaign, messages }: LoadedAudience,
    time: ComingTime | null,
    now: Date,
  ): Promise<string> {
    if (!time) {
      const [run] = await tx
        .insert(whatsappCampaignRuns)
        .values({
          campaignId: campaign.id,
          number: 1,
          plannedAt: now,
          startedAt: now,
        })
        .returning({ id: whatsappCampaignRuns.id });
      return run.id;
    }
    // Whoever hasn't got last time's by now gets this one instead.
    await skipWaiting(tx, campaign.id, 'next_time');
    const { message } = messages[0];
    if (time.rules) {
      await tx
        .update(whatsappCampaignMessages)
        .set({
          rules: time.rules,
          earlier: [
            ...message.earlier,
            { rules: message.rules, until: now.toISOString() },
          ],
          updatedAt: now,
        })
        .where(eq(whatsappCampaignMessages.id, message.id));
    }
    await tx
      .update(whatsappCampaignRuns)
      .set({ startedAt: now, rules: time.rules ?? message.rules })
      .where(eq(whatsappCampaignRuns.id, time.id));
    return time.id;
  }

  private async open(
    tx: Tx,
    loaded: LoadedAudience,
    people: ListPerson[],
    timeZone: string,
    now: Date,
  ): Promise<void> {
    const { id } = loaded.campaign;
    await tx
      .update(whatsappCampaigns)
      .set({
        lockedAt: loaded.wa.lockedAt ?? now,
        plannedPeople: people.length,
        updatedAt: now,
      })
      .where(eq(whatsappCampaigns.campaignId, id));
    await tx
      .update(campaigns)
      .set({ status: 'active', updatedAt: now })
      .where(eq(campaigns.id, id));
    await planWaiting(tx, loaded, timeZone, now);
  }

  /** Pauses for a reason of Meta's or ours; a user's own pause is elsewhere. */
  async pause(
    id: string,
    i: PauseInput & { reason: Exclude<PauseReason, 'user'> },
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
         WHERE m.campaign_id = ${id}::uuid AND t.id = m.template_id AND t.status = 'APPROVED'
           AND m.id = coalesce(${i.messageId ?? null}::uuid, m.id)`);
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

/** A repeat's next time may have its own blanks and picture. */
const messagesOf = (
  { messages }: LoadedAudience,
  time: ComingTime | null,
): ReadyInput['messages'] =>
  readyMessages(messages).map((m) =>
    time?.rules ? { ...m, rules: time.rules } : m,
  );
