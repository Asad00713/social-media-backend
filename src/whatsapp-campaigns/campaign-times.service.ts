// The times of a repeating campaign: what went and what comes, leaving one out,
// and other words for one of them.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import {
  whatsappCampaignRuns,
  whatsappCampaigns,
  type WhatsAppCampaignRun,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import { guardedDb } from '../inbox/contacts/contact-errors';
import { loadWorkspaceTimezone } from '../planner/lib/workspace-time';
import type { Tx } from './audience.queries';
import { campaignError } from './campaign-errors';
import { recordEvent } from './campaign-events';
import { assertReady } from './campaign-lifecycle.service';
import {
  loadCampaign,
  loadMessages,
  lockCampaign,
  touch,
  type LoadedCampaign,
} from './campaign.repository';
import { openStart } from './lib/day-plan';
import { repeatTimes } from './lib/repeat-times';
import { loadCountsByRun, type PeopleCounts } from './report.queries';
import { nextTime, planNextTime, skipTime } from './times.queries';
import type {
  CampaignTimeDto,
  CampaignTimesDto,
} from './types/campaign-api.types';
import type { MessageRules } from './types/message-rules';

const isOpen = (status: string) =>
  status === 'scheduled' || status === 'active' || status === 'paused';

@Injectable()
export class CampaignTimesService {
  private readonly logger = new Logger(CampaignTimesService.name);

  constructor(@Inject(DRIZZLE) private readonly db: DbType) {}

  list(workspaceId: string, id: string): Promise<CampaignTimesDto> {
    return this.guarded('times', workspaceId, async () => {
      const { campaign, wa } = await loadCampaign(this.db, workspaceId, id);
      const [timeZone, [first], runs, counts] = await Promise.all([
        loadWorkspaceTimezone(this.db, workspaceId),
        loadMessages(this.db, id),
        this.db
          .select()
          .from(whatsappCampaignRuns)
          .where(eq(whatsappCampaignRuns.campaignId, id))
          .orderBy(asc(whatsappCampaignRuns.number)),
        loadCountsByRun(this.db, id),
      ]);
      const isRepeat = wa.sendMode === 'repeat' && wa.repeatFrom !== null;
      const all =
        isRepeat && wa.repeat && wa.repeatFrom
          ? repeatTimes(wa.repeat, wa.repeatFrom, timeZone)
          : [];
      const last = runs[runs.length - 1]?.number ?? 0;
      const next = runs.find((r) => !r.startedAt && !r.skippedAt);
      return {
        total: all.length,
        items: isRepeat
          ? runs.map((run) =>
              toTime(
                run,
                counts.get(run.id),
                run.id === next?.id,
                first.message.rules,
              ),
            )
          : [],
        later:
          isOpen(campaign.status) && !wa.stoppedAt
            ? all
                .filter((t) => t.number > last)
                .map((t) => ({
                  number: t.number,
                  plannedAt: openStart(
                    t.at,
                    timeZone,
                    wa.quietHours,
                  ).toISOString(),
                }))
            : [],
      };
    });
  }

  /** "Skip this Friday": the ones after it go as planned. */
  skip(
    workspaceId: string,
    userId: string,
    id: string,
    runId: string,
    now: Date = new Date(),
  ): Promise<void> {
    return this.change('skip', workspaceId, id, runId, async (tx, row, run) => {
      if (run.startedAt || run.skippedAt || run.plannedAt <= now) {
        throw campaignError('TIME_PASSED');
      }
      await skipTime(tx, runId, 'user', now);
      const at = run.plannedAt.toISOString();
      await recordEvent(tx, id, 'time_skipped', { reason: 'user', at }, userId);
      const timeZone = await loadWorkspaceTimezone(tx, workspaceId);
      await planNextTime(tx, row.wa, timeZone, now);
    });
  }

  /** Until its moment, a skipped one can still go. */
  restore(
    workspaceId: string,
    userId: string,
    id: string,
    runId: string,
    now: Date = new Date(),
  ): Promise<void> {
    return this.change(
      'restore',
      workspaceId,
      id,
      runId,
      async (tx, _, run) => {
        if (run.skipReason !== 'user' || run.plannedAt <= now) {
          throw campaignError('TIME_PASSED');
        }
        await tx
          .update(whatsappCampaignRuns)
          .set({ skippedAt: null, skipReason: null })
          .where(eq(whatsappCampaignRuns.id, runId));
        const at = run.plannedAt.toISOString();
        await recordEvent(tx, id, 'time_restored', { at }, userId);
      },
    );
  }

  /** Other blanks or another picture for one time; null = the last ones. */
  setRules(
    workspaceId: string,
    userId: string,
    id: string,
    runId: string,
    rules: MessageRules | null,
    now: Date = new Date(),
  ): Promise<void> {
    return this.change(
      'setRules',
      workspaceId,
      id,
      runId,
      async (tx, _, run) => {
        if (run.startedAt || run.skippedAt) throw campaignError('TIME_PASSED');
        if (rules) {
          const [first] = await loadMessages(tx, id);
          assertReady(
            {
              channelId: null,
              messages: [
                {
                  template: first.template,
                  rules,
                  afterMs: Math.max(0, run.plannedAt.getTime() - now.getTime()),
                },
              ],
              people: 1,
              timeZone: await loadWorkspaceTimezone(tx, workspaceId),
            },
            now,
            // Those have their own notice, and don't stop anyone from writing.
            ['number', 'template'],
          );
        }
        await tx
          .update(whatsappCampaignRuns)
          .set({ rules })
          .where(eq(whatsappCampaignRuns.id, runId));
        const at = run.plannedAt.toISOString();
        await recordEvent(tx, id, 'time_changed', { at }, userId);
      },
    );
  }

  private change(
    what: string,
    workspaceId: string,
    id: string,
    runId: string,
    fn: (
      tx: Tx,
      row: LoadedCampaign,
      run: WhatsAppCampaignRun,
    ) => Promise<void>,
  ): Promise<void> {
    return this.guarded(what, workspaceId, () =>
      this.db.transaction(async (tx) => {
        const row = await lockCampaign(tx, workspaceId, id);
        const { sendMode, stoppedAt } = row.wa;
        const isGoing = isOpen(row.campaign.status) && !stoppedAt;
        if (sendMode !== 'repeat' || !isGoing) {
          throw campaignError('NOT_RUNNING');
        }
        const [run] = await tx
          .select()
          .from(whatsappCampaignRuns)
          .where(
            and(
              eq(whatsappCampaignRuns.id, runId),
              eq(whatsappCampaignRuns.campaignId, id),
            ),
          );
        if (!run) throw campaignError('TIME_NOT_FOUND');
        await fn(tx, row, run);
        await keepStart(tx, row);
        await touch(tx, id);
      }),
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

/** Before its first message, a campaign's start is its next time. */
async function keepStart(tx: Tx, { campaign, wa }: LoadedCampaign) {
  if (wa.lockedAt !== null) return;
  const next = await nextTime(tx, campaign.id);
  if (!next) return;
  await tx
    .update(whatsappCampaigns)
    .set({ startAt: next.plannedAt, updatedAt: sql`now()` })
    .where(eq(whatsappCampaigns.campaignId, campaign.id));
}

function stateOf(
  run: WhatsAppCampaignRun,
  waiting: number,
  isNext: boolean,
): CampaignTimeDto['state'] {
  if (run.startedAt) return waiting > 0 ? 'sending' : 'sent';
  if (run.skippedAt)
    return run.skipReason === 'user' ? 'skipped' : (run.skipReason ?? 'missed');
  return isNext ? 'next' : 'planned';
}

function toTime(
  run: WhatsAppCampaignRun,
  counts: PeopleCounts | undefined,
  isNext: boolean,
  last: MessageRules,
): CampaignTimeDto {
  return {
    id: run.id,
    number: run.number,
    plannedAt: run.plannedAt.toISOString(),
    startedAt: run.startedAt?.toISOString() ?? null,
    state: stateOf(run, counts?.waiting ?? 0, isNext),
    rules: run.rules ?? last,
    isChanged: !run.startedAt && run.rules !== null,
    people: counts
      ? {
          total: counts.total,
          reached: counts.reached,
          read: counts.read,
          replied: counts.replied,
        }
      : null,
  };
}
