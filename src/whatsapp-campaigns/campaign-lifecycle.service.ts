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
  type LoadedCampaign,
} from './campaign.repository';
import { isUsNumber } from './lib/audience';
import { openStart } from './lib/day-plan';
import {
  readyProblems,
  type ReadyInput,
  type ReadyProblem,
} from './lib/readiness';
import { META_LIMIT_REST_MS, RETRYABLE } from './lib/send-outcome';
import { markPaused, planWaiting, skipWaiting } from './run.queries';
import type { MessageRules } from './types/message-rules';
import { usableTemplate } from './whatsapp-campaigns.service';

const NOT_PAUSED = {
  pausedAt: null,
  pauseReason: null,
  pauseUntil: null,
  pauseCode: null,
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
            ? { sendMode: 'now' as const, startAt: null }
            : { sendMode: row.wa.sendMode, startAt: row.wa.startAt };
        assertReady(
          {
            channelId: row.wa.channelId,
            template: loaded.template,
            rules: loaded.rules,
            people,
            timeZone,
            when,
          },
          now,
        );
        if (people !== choice.people) {
          throw campaignError('PEOPLE_CHANGED', { people });
        }
        const asked = when.sendMode === 'later' ? when.startAt! : now;
        const open = openStart(asked, timeZone, row.wa.quietHours);
        const startAt = choice.startNow ? asked : open;
        const isLater = startAt > now;
        const isApproval = row.wa.approval === 'asked';
        await tx
          .update(whatsappCampaigns)
          .set({
            sendMode: when.sendMode,
            startAt,
            launchedByUserId: userId,
            plannedPeople: people,
            quietOffUntil: choice.startNow && open > asked ? open : null,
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
            startAt: wa.sendMode === 'now' ? null : wa.startAt,
            launchedByUserId: null,
            plannedPeople: 0,
            quietOffUntil: null,
            leaveOutLate: false,
            goFirstAt: null,
            approval: null,
            updatedAt: new Date(),
          })
          .where(eq(whatsappCampaigns.campaignId, id));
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
      const { row, isLater } = await this.db.transaction(async (tx) => {
        const row = await lockCampaign(tx, workspaceId, id);
        if (row.campaign.status !== 'paused') throw campaignError('NOT_PAUSED');
        const loaded = await this.audience.load(tx, workspaceId, id);
        const leaveOutLate = choice.leaveOutLate ?? row.wa.leaveOutLate;
        const timeZone = await loadWorkspaceTimezone(tx, workspaceId);
        const isStarted = row.wa.lockedAt !== null;
        const people = loaded.audience.getting.length;
        assertReady(
          {
            channelId: row.wa.channelId,
            template: loaded.template,
            rules: loaded.rules,
            // Once it has started its list no longer comes from the lists.
            people: isStarted ? 1 : people,
            timeZone,
          },
          now,
          isStarted && leaveOutLate ? ['offer_ended'] : [],
        );
        if (!isStarted && people !== choice.people) {
          throw campaignError('PEOPLE_CHANGED', { people });
        }
        // A new time was chosen while it was paused: it keeps to it.
        const { sendMode, startAt, quietHours } = row.wa;
        const isLater =
          !isStarted &&
          sendMode === 'later' &&
          startAt !== null &&
          startAt > now;
        await tx
          .update(whatsappCampaigns)
          .set({
            ...NOT_PAUSED,
            leaveOutLate,
            ...(isStarted
              ? {}
              : {
                  plannedPeople: people,
                  launchedByUserId: userId,
                  startAt: isLater
                    ? openStart(startAt, timeZone, quietHours)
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
        return { row, isLater };
      });
      if (isLater) return;
      if (row.wa.lockedAt === null) await this.begin(id, now);
      else await this.wake(row);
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
        await tx
          .update(whatsappCampaigns)
          .set({ ...NOT_PAUSED, stoppedAt: now, updatedAt: now })
          .where(eq(whatsappCampaigns.campaignId, id));
        await setStatus(tx, id, { status: 'completed' });
        await tx.execute(sql`
        UPDATE whatsapp_campaign_runs SET finished_at = ${now.toISOString()}::timestamptz
         WHERE campaign_id = ${id}::uuid AND finished_at IS NULL`);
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
         ORDER BY w.go_first_at DESC NULLS LAST, w.locked_at, c.id`);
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

  /** Another message, or other values in it, for whoever is still waiting. */
  changeRest(
    workspaceId: string,
    userId: string,
    id: string,
    i: { templateId: string; rules: MessageRules },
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
          template,
          rules: i.rules,
          people: 1,
          timeZone: await loadWorkspaceTimezone(tx, workspaceId),
        },
        now,
      );
      const [first] = await loadMessages(tx, id);
      await tx
        .update(whatsappCampaignMessages)
        .set({
          templateId: i.templateId,
          rules: i.rules,
          earlier: [
            ...first.message.earlier,
            { rules: first.message.rules, until: now.toISOString() },
          ],
          updatedAt: now,
        })
        .where(eq(whatsappCampaignMessages.id, first.message.id));
      if (template.category !== 'UTILITY') await this.leaveOutUs(tx, id);
      const { pauseReason } = row.wa;
      if (
        pauseReason === 'template_paused' ||
        pauseReason === 'template_disabled'
      ) {
        // It can go on because of this change, not because of Meta.
        await tx
          .update(whatsappCampaigns)
          .set({ allowedAgainAt: now })
          .where(eq(whatsappCampaigns.campaignId, id));
      }
      const left = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM whatsapp_campaign_recipients
         WHERE campaign_id = ${id}::uuid AND state = 'waiting'`);
      await setStatus(tx, id, {});
      await recordEvent(
        tx,
        id,
        'changed',
        {
          people: Number(left.rows[0]?.n ?? 0),
          isNewTemplate: first.message.templateId !== i.templateId,
        },
        userId,
      );
    });
  }

  /** Meta delivers no marketing there, and the list was made for another kind. */
  private async leaveOutUs(tx: Tx, id: string): Promise<void> {
    const res = await tx.execute<{ id: string; phone: string }>(sql`
      SELECT id, phone_e164 AS phone FROM whatsapp_campaign_recipients
       WHERE campaign_id = ${id}::uuid AND state = 'waiting' AND phone_e164 LIKE '+1%'`);
    const ids = res.rows.filter((r) => isUsNumber(r.phone)).map((r) => r.id);
    if (ids.length === 0) return;
    await tx.execute(sql`
      UPDATE whatsapp_campaign_recipients
         SET state = 'skipped', reason = 'us_number', next_try_at = NULL
       WHERE state = 'waiting'
         AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)`);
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
        const [first] = await loadMessages(tx, id);
        const timeZone = await loadWorkspaceTimezone(tx, workspaceId);
        assertReady(
          {
            channelId: row.wa.channelId,
            template: first?.template ?? null,
            rules: first?.message.rules ?? { blanks: [] },
            people: 1,
            timeZone,
          },
          now,
        );
        const res = await tx.execute(sql`
          UPDATE whatsapp_campaign_recipients
             SET state = 'waiting', reason = NULL, error_code = NULL,
                 attempts = 0, meta_message_id = NULL, thread_key = NULL,
                 claimed_at = NULL, sent_at = NULL, failed_at = NULL,
                 next_try_at = NULL, planned_on = NULL
           WHERE campaign_id = ${id}::uuid AND state = 'failed'
             AND reason IN (SELECT jsonb_array_elements_text(${JSON.stringify(RETRYABLE)}::jsonb))
             AND (reason <> 'meta_limit'
               OR failed_at <= ${new Date(now.getTime() - META_LIMIT_REST_MS).toISOString()}::timestamptz)`);
        const people = res.rowCount ?? 0;
        if (people === 0) throw campaignError('NOTHING_TO_RETRY');
        if (status === 'completed') {
          await setStatus(tx, id, { status: 'active' });
          await tx
            .update(whatsappCampaigns)
            .set({ stoppedAt: null })
            .where(eq(whatsappCampaigns.campaignId, id));
          await tx.execute(sql`
            UPDATE whatsapp_campaign_runs SET finished_at = NULL
             WHERE campaign_id = ${id}::uuid`);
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
