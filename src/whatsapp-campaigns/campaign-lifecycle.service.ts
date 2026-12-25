// What a person does with a campaign: launch it, pause and continue it, stop
// it, change what the rest get, try again. Each action locks the campaign, so
// two people pressing two buttons can't leave it in between.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { campaigns } from '../drizzle/schema/campaigns.schema';
import {
  whatsappCampaignMessages,
  whatsappCampaigns,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import { guardedDb } from '../inbox/contacts/contact-errors';
import { loadWorkspaceTimezone } from '../planner/lib/workspace-time';
import { sharedAccounts, type Tx } from './audience.queries';
import { CampaignAccountService } from './campaign-account.service';
import { CampaignAudienceService } from './campaign-audience.service';
import { campaignError } from './campaign-errors';
import { recordEvent } from './campaign-events';
import { CampaignNotifyService } from './campaign-notify.service';
import { CampaignRunService } from './campaign-run.service';
import {
  loadCampaign,
  loadMessages,
  lockCampaign,
  whenOf,
  type LoadedCampaign,
  type LoadedMessage,
} from './campaign.repository';
import { firstOpenPosition, skipUs } from './follow-up.queries';
import { openStart } from './lib/day-plan';
import {
  readyMessages,
  readyProblems,
  type ReadyInput,
  type ReadyProblem,
} from './lib/readiness';
import { firstRepeatTime } from './lib/repeat-times';
import { META_LIMIT_REST_MS, RETRYABLE } from './lib/send-outcome';
import { markPaused, planWaiting, skipWaiting } from './run.queries';
import {
  dropComingTimes,
  planNextTime,
  type ComingTime,
} from './times.queries';
import type { MessageRules } from './types/message-rules';
import { forgetTimeRules, usableTemplate } from './whatsapp-campaigns.service';

const NOT_PAUSED = {
  pausedAt: null,
  pauseReason: null,
  pauseUntil: null,
  pauseCode: null,
  pauseMessageId: null,
  allowedAgainAt: null,
};

export interface LaunchChoice {
  /** The number the user confirmed; a different one now is asked again. */
  people: number;
  /** The campaign as they read it; a later change is asked again. */
  updatedAt?: string;
  /** Quiet hours don't hold the first messages. */
  startNow?: boolean;
  /** People whose turn comes after the offer ends are left out. */
  leaveOutLate?: boolean;
}

/** Throws unless the campaign can go; the screen shows what is missing. */
export function assertReady(
  input: ReadyInput,
  now: Date,
  ignored: ReadyProblem[] = [],
): void {
  const problems = readyProblems(input, now).filter(
    (p) => !ignored.includes(p),
  );
  if (problems.includes('time_passed')) throw campaignError('START_PASSED');
  if (problems.length > 0) throw campaignError('NOT_READY', { problems });
}

@Injectable()
export class CampaignLifecycleService {
  private readonly logger = new Logger(CampaignLifecycleService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly audience: CampaignAudienceService,
    private readonly accounts: CampaignAccountService,
    private readonly runs: CampaignRunService,
    private readonly notify: CampaignNotifyService,
  ) {}

  /** Launches a draft, or approves the one a Member asked about. */
  launch(
    workspaceId: string,
    userId: string,
    id: string,
    choice: LaunchChoice,
    now: Date = new Date(),
  ): Promise<void> {
    return this.go('draft', workspaceId, userId, id, choice, now);
  }

  /** A scheduled campaign goes now instead. */
  sendNow(
    workspaceId: string,
    userId: string,
    id: string,
    choice: LaunchChoice,
    now: Date = new Date(),
  ): Promise<void> {
    return this.go('scheduled', workspaceId, userId, id, choice, now);
  }

  private go(
    from: 'draft' | 'scheduled',
    workspaceId: string,
    userId: string,
    id: string,
    choice: LaunchChoice,
    now: Date,
  ): Promise<void> {
    return this.guarded('launch', workspaceId, async () => {
      const { wa } = await loadCampaign(this.db, workspaceId, id);
      if (wa.channelId !== null) {
        const { channelId, wabaId } = wa;
        await this.accounts.refresh({ workspaceId, channelId, wabaId });
      }
      const done = await this.db.transaction(async (tx) => {
        const row = await lockCampaign(tx, workspaceId, id);
        if (row.campaign.status !== from) {
          throw campaignError(
            from === 'draft' ? 'CAMPAIGN_NOT_DRAFT' : 'NOT_SCHEDULED',
          );
        }
        const isRepeat = row.wa.sendMode === 'repeat';
        if (isRepeat && from === 'scheduled') {
          throw campaignError('SENDS_REPEATEDLY');
        }
        if (
          choice.updatedAt &&
          new Date(choice.updatedAt).getTime() !==
            row.campaign.updatedAt.getTime()
        ) {
          throw campaignError('CAMPAIGN_CHANGED');
        }
        const loaded = await this.audience.load(tx, workspaceId, id);
        const timeZone = await loadWorkspaceTimezone(tx, workspaceId);
        const people = loaded.audience.getting.length;
        const when =
          from === 'scheduled'
            ? { ...whenOf(row.wa, now, timeZone), sendMode: 'now' as const }
            : whenOf(row.wa, now, timeZone);
        assertReady(
          {
            channelId: row.wa.channelId,
            messages: readyMessages(loaded.messages),
            people,
            timeZone,
            when,
          },
          now,
        );
        if (people !== choice.people) {
          throw campaignError('PEOPLE_CHANGED', { people });
        }
        const first = isRepeat
          ? firstRepeatTime(row.wa.repeat, now, timeZone)
          : null;
        const asked =
          first?.at ?? (when.sendMode === 'later' ? when.startAt! : now);
        const open = openStart(asked, timeZone, row.wa.quietHours);
        const startNow = !isRepeat && choice.startNow === true;
        const startAt = startNow ? asked : open;
        const isLater = startAt > now;
        const isApproval = row.wa.approval === 'asked';
        await tx
          .update(whatsappCampaigns)
          .set({
            sendMode: when.sendMode,
            startAt,
            repeatFrom: first?.date ?? null,
            launchedByUserId: userId,
            plannedPeople: people,
            quietOffUntil: startNow && open > asked ? open : null,
            // "Send now" keeps what was decided when it was scheduled.
            leaveOutLate:
              choice.leaveOutLate ??
              (from === 'scheduled' && row.wa.leaveOutLate),
            ...(isApproval
              ? {
                  approval: 'approved' as const,
                  decidedByUserId: userId,
                  decidedAt: now,
                  decisionNote: null,
                }
              : {}),
            updatedAt: now,
          })
          .where(eq(whatsappCampaigns.campaignId, id));
        await tx
          .update(campaigns)
          .set({
            status: isLater ? 'scheduled' : 'active',
            launchedAt: now,
            updatedAt: now,
          })
          .where(eq(campaigns.id, id));
        if (first) {
          const wa = { ...row.wa, repeatFrom: first.date };
          await planNextTime(tx, wa, timeZone, now);
        }
        if (isApproval) await recordEvent(tx, id, 'approved', {}, userId);
        await recordEvent(
          tx,
          id,
          'launched',
          { people, startAt: startAt.toISOString() },
          userId,
        );
        return {
          isLater,
          tellAsker: isApproval && row.wa.askedByUserId !== userId,
        };
      });
      if (done.tellAsker) await this.notify.tell(id, { kind: 'approved' });
      if (!done.isLater) await this.begin(id, now);
    });
  }

  /** Back to a draft, until the first message has gone. */
  cancel(workspaceId: string, userId: string, id: string): Promise<void> {
    return this.change(
      'cancel',
      workspaceId,
      id,
      async (tx, { campaign, wa }) => {
        if (campaign.status === 'draft' || wa.lockedAt !== null) {
          throw campaignError('NOT_SCHEDULED');
        }
        await tx
          .update(whatsappCampaigns)
          .set({
            ...NOT_PAUSED,
            startAt: wa.sendMode === 'later' ? wa.startAt : null,
            repeatFrom: null,
            launchedByUserId: null,
            plannedPeople: 0,
            quietOffUntil: null,
            leaveOutLate: false,
            goFirstAt: null,
            approval: null,
            updatedAt: new Date(),
          })
          .where(eq(whatsappCampaigns.campaignId, id));
        // None of a repeat's times has started, or it would be locked.
        await tx.execute(sql`
          DELETE FROM whatsapp_campaign_runs WHERE campaign_id = ${id}::uuid`);
        await setStatus(tx, id, { status: 'draft', launchedAt: null });
        await recordEvent(tx, id, 'cancelled', {}, userId);
      },
    );
  }

  pause(workspaceId: string, userId: string, id: string): Promise<void> {
    return this.change('pause', workspaceId, id, async (tx, { campaign }) => {
      if (campaign.status !== 'active') throw campaignError('NOT_RUNNING');
      await markPaused(tx, id, { reason: 'user' }, new Date());
      await recordEvent(tx, id, 'paused', { reason: 'user' }, userId);
    });
  }

  resume(
    workspaceId: string,
    userId: string,
    id: string,
    choice: { people?: number; leaveOutLate?: boolean },
    now: Date = new Date(),
  ): Promise<void> {
    return this.guarded('resume', workspaceId, async () => {
      const { row, isLater, starts } = await this.db.transaction(async (tx) => {
        const row = await lockCampaign(tx, workspaceId, id);
        if (row.campaign.status !== 'paused') throw campaignError('NOT_PAUSED');
        const loaded = await this.audience.load(tx, workspaceId, id);
        const leaveOutLate = choice.leaveOutLate ?? row.wa.leaveOutLate;
        const timeZone = await loadWorkspaceTimezone(tx, workspaceId);
        const isStarted = row.wa.lockedAt !== null;
        const isRepeat = row.wa.sendMode === 'repeat';
        const next = isRepeat
          ? (await planNextTime(tx, row.wa, timeZone, now)).next
          : null;
        if (isRepeat && !isStarted && !next) {
          throw campaignError('START_PASSED');
        }
        const isAsked = !isStarted || row.wa.pauseReason === 'more_people';
        const people = loaded.audience.getting.length;
        assertReady(
          {
            channelId: row.wa.channelId,
            messages: isStarted
              ? await openMessages(tx, loaded, next, now)
              : messagesOfTime(loaded.messages, next, now),
            // Once it has started its list no longer comes from the lists.
            people: isAsked ? people : 1,
            timeZone,
          },
          now,
          isStarted && leaveOutLate ? ['offer_ended'] : [],
        );
        if (isAsked && people !== choice.people) {
          throw campaignError('PEOPLE_CHANGED', { people });
        }
        // A new time was chosen while it was paused: it keeps to it.
        const { sendMode, startAt, quietHours } = row.wa;
        const goesAt =
          next?.plannedAt ?? (sendMode === 'later' ? startAt : null);
        const isLater = !isStarted && goesAt !== null && goesAt > now;
        await tx
          .update(whatsappCampaigns)
          .set({
            ...NOT_PAUSED,
            leaveOutLate,
            ...(isAsked ? { plannedPeople: people } : {}),
            ...(isStarted
              ? {}
              : {
                  launchedByUserId: userId,
                  startAt: isLater
                    ? openStart(goesAt, timeZone, quietHours)
                    : now,
                }),
            updatedAt: now,
          })
          .where(eq(whatsappCampaigns.campaignId, id));
        await tx.execute(sql`
          UPDATE whatsapp_campaign_recipients SET next_try_at = NULL
           WHERE campaign_id = ${id}::uuid AND state = 'waiting'`);
        await setStatus(tx, id, { status: isLater ? 'scheduled' : 'active' });
        await recordEvent(tx, id, 'resumed', {}, userId);
        if (isStarted) await planWaiting(tx, row, timeZone, now);
        const isDue = next !== null && next.plannedAt <= now;
        return { row, isLater, starts: !isStarted || isDue };
      });
      if (isLater) return;
      if (starts) await this.begin(id, now);
      if (row.wa.lockedAt !== null) await this.wake(row);
    });
  }

  /** Whoever hasn't got it yet never gets it. */
  stop(workspaceId: string, userId: string, id: string): Promise<void> {
    return this.change(
      'stop',
      workspaceId,
      id,
      async (tx, { campaign, wa }) => {
        const isGoing =
          campaign.status === 'active' || campaign.status === 'paused';
        if (!isGoing || wa.lockedAt === null)
          throw campaignError('NOT_RUNNING');
        const now = new Date();
        const people = await skipWaiting(tx, id, 'campaign_stopped');
        await dropComingTimes(tx, id);
        await tx
          .update(whatsappCampaigns)
          .set({ ...NOT_PAUSED, stoppedAt: now, updatedAt: now })
          .where(eq(whatsappCampaigns.campaignId, id));
        await setStatus(tx, id, { status: 'completed' });
        await tx.execute(sql`
        UPDATE whatsapp_campaign_runs SET finished_at = ${now.toISOString()}::timestamptz
         WHERE campaign_id = ${id}::uuid AND finished_at IS NULL
           AND started_at IS NOT NULL`);
        await recordEvent(tx, id, 'stopped', { people }, userId);
      },
    );
  }

  /** Takes the daily limit before the other campaigns that share it. */
  async goFirst(
    workspaceId: string,
    userId: string,
    id: string,
    now: Date = new Date(),
  ): Promise<void> {
    await this.change('goFirst', workspaceId, id, async (tx, row) => {
      const { status } = row.campaign;
      if (status !== 'active' && status !== 'scheduled') {
        throw campaignError('NOT_RUNNING');
      }
      await tx
        .update(whatsappCampaigns)
        .set({ goFirstAt: now, updatedAt: now })
        .where(eq(whatsappCampaigns.campaignId, id));
      await recordEvent(tx, id, 'changed', { goesFirst: true }, userId);
      // Everyone's days are given out again, in the new order.
      const others = await tx.execute<{ id: string; workspace_id: string }>(sql`
        SELECT c.id, c.workspace_id
          FROM whatsapp_campaigns w
          JOIN campaigns c ON c.id = w.campaign_id AND c.status = 'active'
         WHERE w.waba_id IN (${sharedAccounts(row.wa.wabaId)})
           AND w.locked_at IS NOT NULL
         ORDER BY w.go_first_at DESC NULLS LAST,
                  (w.send_mode = 'repeat') IS TRUE DESC, w.locked_at, c.id`);
      await tx.execute(sql`
        UPDATE whatsapp_campaign_recipients SET planned_on = NULL
         WHERE state = 'waiting' AND campaign_id IN
               (SELECT jsonb_array_elements_text(${JSON.stringify(others.rows.map((o) => o.id))}::jsonb)::uuid)`);
      for (const o of others.rows) {
        await planWaiting(
          tx,
          await loadCampaign(tx, o.workspace_id, o.id),
          await loadWorkspaceTimezone(tx, o.workspace_id),
          now,
        );
      }
    });
  }

  /**
   * Another message, or other values in it, for whoever hasn't got it yet: the
   * paused one, unless `messageId` names another. In a repeat it also goes at
   * the times to come.
   */
  changeRest(
    workspaceId: string,
    userId: string,
    id: string,
    i: { messageId?: string; templateId: string; rules: MessageRules },
    now: Date = new Date(),
  ): Promise<void> {
    return this.change('changeRest', workspaceId, id, async (tx, row) => {
      const { status } = row.campaign;
      if (
        (status !== 'active' && status !== 'paused') ||
        row.wa.lockedAt === null
      ) {
        throw campaignError('NOT_RUNNING');
      }
      const messages = await loadMessages(tx, id);
      const wanted = i.messageId ?? row.wa.pauseMessageId;
      const chosen = wanted
        ? messages.find((m) => m.message.id === wanted)
        : messages[0];
      if (!chosen) throw campaignError('MESSAGE_NOT_FOUND');
      const { message } = chosen;
      const template = await usableTemplate(
        tx,
        workspaceId,
        id,
        row.wa.wabaId,
        i.templateId,
      );
      assertReady(
        {
          channelId: row.wa.channelId,
          messages: [{ template, rules: i.rules, afterMs: 0 }],
          people: 1,
          timeZone: await loadWorkspaceTimezone(tx, workspaceId),
        },
        now,
      );
      const isNewTemplate = message.templateId !== i.templateId;
      await tx
        .update(whatsappCampaignMessages)
        .set({
          templateId: i.templateId,
          rules: i.rules,
          earlier: [
            ...message.earlier,
            { rules: message.rules, until: now.toISOString() },
          ],
          updatedAt: now,
        })
        .where(eq(whatsappCampaignMessages.id, message.id));
      if (isNewTemplate) {
        await forgetTimeRules(tx, id);
      }
      if (template.category !== 'UTILITY') {
        const waiting = await tx.execute<{ id: string; phone: string }>(sql`
          SELECT id, phone_e164 AS phone FROM whatsapp_campaign_recipients
           WHERE message_id = ${message.id}::uuid AND state = 'waiting'
             AND phone_e164 LIKE '+1%'`);
        await skipUs(tx, waiting.rows);
      }
      const { pauseReason, pauseMessageId } = row.wa;
      if (
        (pauseReason === 'template_paused' ||
          pauseReason === 'template_disabled') &&
        message.id === (pauseMessageId ?? messages[0].message.id)
      ) {
        // It can go on because of this change, not because of Meta.
        await tx
          .update(whatsappCampaigns)
          .set({ allowedAgainAt: now })
          .where(eq(whatsappCampaigns.campaignId, id));
      }
      const left = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM whatsapp_campaign_recipients
         WHERE message_id = ${message.id}::uuid AND state = 'waiting'`);
      await setStatus(tx, id, {});
      await recordEvent(
        tx,
        id,
        'changed',
        {
          people: Number(left.rows[0]?.n ?? 0),
          isNewTemplate,
          ...(message.position > 1 ? { position: message.position } : {}),
        },
        userId,
      );
    });
  }

  /** Sends again to the people a second try can reach. */
  retry(
    workspaceId: string,
    userId: string,
    id: string,
    now: Date = new Date(),
  ): Promise<void> {
    return this.guarded('retry', workspaceId, async () => {
      const row = await this.db.transaction(async (tx) => {
        const row = await lockCampaign(tx, workspaceId, id);
        const { status } = row.campaign;
        if (row.wa.lockedAt === null) throw campaignError('NOT_RUNNING');
        const messages = await loadMessages(tx, id);
        const timeZone = await loadWorkspaceTimezone(tx, workspaceId);
        const canRetry = sql`
          r.campaign_id = ${id}::uuid AND r.state = 'failed'
          AND r.reason IN (SELECT jsonb_array_elements_text(${JSON.stringify(RETRYABLE)}::jsonb))
          AND (r.reason <> 'meta_limit'
            OR r.failed_at <= ${new Date(now.getTime() - META_LIMIT_REST_MS).toISOString()}::timestamptz)
          -- Of a repeat, only its last time: older words are over.
          AND r.run_id = (SELECT x.id FROM whatsapp_campaign_runs x
                           WHERE x.campaign_id = ${id}::uuid AND x.started_at IS NOT NULL
                           ORDER BY x.started_at DESC LIMIT 1)`;
        const found = await tx.execute<{ id: string }>(sql`
          SELECT DISTINCT r.message_id AS id FROM whatsapp_campaign_recipients r
           WHERE ${canRetry}`);
        const again = new Set(found.rows.map((r) => r.id));
        if (again.size === 0) throw campaignError('NOTHING_TO_RETRY');
        assertReady(
          {
            channelId: row.wa.channelId,
            messages: messages
              .filter((m) => again.has(m.message.id))
              .map((m) => ({
                template: m.template,
                rules: m.message.rules,
                afterMs: 0,
              })),
            people: 1,
            timeZone,
          },
          now,
        );
        const res = await tx.execute(sql`
          UPDATE whatsapp_campaign_recipients r
             SET state = 'waiting', reason = NULL, error_code = NULL,
                 attempts = 0, meta_message_id = NULL, thread_key = NULL,
                 claimed_at = NULL, sent_at = NULL, failed_at = NULL,
                 next_try_at = NULL, planned_on = NULL
           WHERE ${canRetry}`);
        const people = res.rowCount ?? 0;
        if (status === 'completed') {
          await setStatus(tx, id, { status: 'active' });
          // A series that was stopped stays so: its follow-ups don't go.
          if (messages.length === 1) {
            await tx
              .update(whatsappCampaigns)
              .set({ stoppedAt: null })
              .where(eq(whatsappCampaigns.campaignId, id));
          }
        }
        if (status === 'completed' || row.wa.sendMode === 'repeat') {
          await tx.execute(sql`
            UPDATE whatsapp_campaign_runs x SET finished_at = NULL
             WHERE x.campaign_id = ${id}::uuid
               AND EXISTS (SELECT 1 FROM whatsapp_campaign_recipients r
                            WHERE r.run_id = x.id AND r.state = 'waiting')`);
        }
        await recordEvent(tx, id, 'retried', { people }, userId);
        await planWaiting(tx, row, timeZone, now);
        return row;
      });
      await this.wake(row);
    });
  }

  /** The minute's sweep starts it when this fails. */
  private async begin(id: string, now: Date): Promise<void> {
    try {
      await this.runs.start(id, now);
    } catch {
      this.logger.warn(`Campaign ${id} starts with the next sweep`);
    }
  }

  private async wake({ wa }: LoadedCampaign): Promise<void> {
    if (wa.channelId !== null) await this.runs.wake(wa.channelId);
  }

  private change(
    what: string,
    workspaceId: string,
    id: string,
    fn: (tx: Tx, row: LoadedCampaign) => Promise<void>,
  ): Promise<void> {
    return this.guarded(what, workspaceId, () =>
      this.db.transaction(async (tx) =>
        fn(tx, await lockCampaign(tx, workspaceId, id)),
      ),
    );
  }

  private guarded<T>(
    what: string,
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return guardedDb(this.logger, `waCampaign.${what}`, workspaceId, fn);
  }
}

async function setStatus(
  tx: Tx,
  id: string,
  set: Partial<typeof campaigns.$inferInsert>,
): Promise<void> {
  await tx
    .update(campaigns)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(campaigns.id, id));
}

/** The first message as the next time of a repeat sends it, and all after it. */
const messagesOfTime = (
  messages: LoadedMessage[],
  next: ComingTime | null,
  now: Date,
): ReadyInput['messages'] =>
  readyMessages(messages).map((m) =>
    next
      ? {
          ...m,
          rules: next.rules ?? m.rules,
          afterMs: Math.max(0, next.plannedAt.getTime() - now.getTime()),
        }
      : m,
  );

/** The messages of a started campaign that still have someone to go to. */
async function openMessages(
  tx: Tx,
  {
    campaign,
    messages,
  }: { campaign: { id: string }; messages: LoadedMessage[] },
  next: ComingTime | null,
  now: Date,
): Promise<ReadyInput['messages']> {
  const from = await firstOpenPosition(tx, campaign.id, now);
  return [
    ...readyMessages(messages, from),
    ...(next ? messagesOfTime(messages, next, now) : []),
  ];
}
