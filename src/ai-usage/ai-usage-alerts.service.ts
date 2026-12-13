import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { and, eq } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import {
  aiUsageAlerts,
  type AiUsageAlertScope,
} from '../drizzle/schema/ai-usage-alerts.schema';
import { workspace } from '../drizzle/schema/workspace.schema';
import { AppLinks } from '../email/links/app-links';
import { formatDay } from '../email/links/format-when';
import { AI_CREDITS_ALERT } from '../email/templates/billing/ai-credits-alert';
import { NotificationEmitterService } from '../notifications/notification-emitter.service';
import { NotifyService } from '../notifications/notify.service';
import { RecipientsService } from '../notifications/recipients.service';
import { liveWorkspaces } from '../posts/soft-delete/soft-delete';
import {
  assessAllowance,
  dailyCapEnforced,
  thresholdsReached,
  utcDay,
  type AlertThreshold,
  type Allowance,
  type UsageCounters,
} from './daily-cap';
import { AI_CREDITS_CHARGED, type AiCreditsCharged } from './charge-events';

interface Due {
  scope: AiUsageAlertScope;
  threshold: AlertThreshold;
  key: string;
}

const FALLBACK_TIMEZONE = 'UTC';
const fmt = (n: number) => n.toLocaleString('en-US');

/**
 * Tells a workspace's owner when its AI credits reach 80% and 100% of the
 * day's or the month's allowance (audit #9) — through the existing
 * `billing_alert` event, the same person and switch as payment alerts.
 *
 * - Monthly thresholds: bell + email (at most two emails a month).
 * - Daily thresholds: bell only. An email on every busy day trains people to
 *   filter the one that matters, and the refusal already says it in the moment.
 *
 * ## Once only, by claim
 *
 * Once past 80%, EVERY later charge in the period reaches the threshold
 * again, and two concurrent turns reach it together. Each threshold is
 * CLAIMED in `ai_usage_alerts` (`INSERT … ON CONFLICT DO NOTHING RETURNING`)
 * and only the winner notifies — the `billing_payment_alerts` shape.
 *
 * Every threshold reached is claimed, but each period tells only its highest
 * won claim: a single charge that jumps from 70% to 100% sends "out of
 * credits", not "80%" and then "out" in the same second. Claiming the 80 as
 * well is what stops it from firing later in the period. The two periods are
 * told separately (see `toSend`).
 *
 * The month's key carries its limit, so buying credits re-arms both alerts
 * for the larger allowance.
 *
 * ## Never into the charge
 *
 * `afterCharge` never throws. It runs after credits were spent; a failed
 * notification must not turn a successful AI call into an error.
 */
@Injectable()
export class AiUsageAlertsService {
  private readonly logger = new Logger(AiUsageAlertsService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly notify: NotifyService,
    private readonly emitter: NotificationEmitterService,
    private readonly recipients: RecipientsService,
    private readonly links: AppLinks,
  ) {}

  /** Both meters emit this after every billable charge. */
  @OnEvent(AI_CREDITS_CHARGED, { async: true })
  async onCharged(e: AiCreditsCharged): Promise<void> {
    await this.afterCharge(e.workspaceId, e.counters, e.chargedAt);
  }

  async afterCharge(
    workspaceId: string,
    counters: UsageCounters,
    now: Date = new Date(),
  ): Promise<void> {
    try {
      const allowance = assessAllowance(counters, now);
      const due = this.due(workspaceId, counters, allowance, now);
      if (due.length === 0) return;

      const won: Due[] = [];
      for (const d of due) if (await this.claim(workspaceId, d)) won.push(d);
      if (won.length === 0) return;

      for (const tell of this.toSend(won)) {
        await this.send(workspaceId, tell, allowance);
      }
    } catch (err) {
      this.logger.error(
        `AI usage alert for workspace ${workspaceId} failed: ${(err as Error)?.message ?? String(err)}`,
      );
    }
  }

  /** Every threshold reached, in both periods, with its once-only key. */
  private due(
    workspaceId: string,
    counters: UsageCounters,
    a: Allowance,
    now: Date,
  ): Due[] {
    // The limit is in the month's key: buying credits mid-period raises it,
    // and the larger allowance deserves its own 80% and 100% — without it,
    // the second time a workspace ran dry that month would be silent.
    const month = `${
      counters.aiTokensResetDate ? utcDay(counters.aiTokensResetDate) : 'none'
    }:${a.monthly.limit}`;
    const day = utcDay(now);
    return [
      ...thresholdsReached(a.monthly.used, a.monthly.limit).map((t) => ({
        scope: 'month' as const,
        threshold: t,
        key: `${workspaceId}:month:${month}:${t}`,
      })),
      // No daily alerts while the daily cap is off: "today's credits are
      // used up" would announce a limit that refuses nothing.
      ...(dailyCapEnforced()
        ? thresholdsReached(a.daily.used, a.daily.limit)
        : []
      ).map((t) => ({
        scope: 'day' as const,
        threshold: t,
        key: `${workspaceId}:day:${day}:${t}`,
      })),
    ];
  }

  /**
   * What to tell, from the claims this charge won: the highest threshold of
   * EACH period. The periods are not ranked against each other — a claim
   * won and not sent is an alert lost for good, and the month's alert is the
   * one that carries the email. Within a period, 100 supersedes 80.
   *
   * One exception: once the month is out, "today is used up" says nothing
   * new, so the day's alert is dropped.
   */
  private toSend(won: Due[]): Due[] {
    const top = (scope: AiUsageAlertScope) =>
      won
        .filter((d) => d.scope === scope)
        .sort((x, y) => y.threshold - x.threshold)[0];
    const month = top('month');
    const day = top('day');
    if (month?.threshold === 100) return [month];
    return [month, day].filter((d): d is Due => d !== undefined);
  }

  private async claim(workspaceId: string, d: Due): Promise<boolean> {
    const rows = await this.db
      .insert(aiUsageAlerts)
      .values({
        workspaceId,
        alertKey: d.key,
        scope: d.scope,
        threshold: d.threshold,
      })
      .onConflictDoNothing({ target: aiUsageAlerts.alertKey })
      .returning({ id: aiUsageAlerts.id });
    return rows.length > 0;
  }

  private async send(workspaceId: string, d: Due, a: Allowance): Promise<void> {
    const [owner] = await this.db
      .select({ ownerId: workspace.ownerId })
      .from(workspace)
      .where(and(eq(workspace.id, workspaceId), liveWorkspaces()));
    if (!owner?.ownerId) return;

    const info = await this.recipients.workspace(workspaceId);
    const name = info?.name ?? 'Your workspace';
    const timezone = info?.timezone || FALLBACK_TIMEZONE;
    const copy = bellCopy(d, a, name, timezone);
    const resetsOn = a.monthly.resetsAt
      ? formatDay(a.monthly.resetsAt, timezone)
      : null;

    await this.notify.notify({
      userId: owner.ownerId,
      workspaceId,
      event: 'billing_alert',
      bell: () =>
        this.emitter.aiUsageAlert(owner.ownerId, copy.title, copy.message, {
          priority: d.threshold === 100 ? 'high' : 'medium',
          actionUrl: `/w/${workspaceId}/settings/billing`,
          metadata: {
            workspaceId,
            scope: d.scope,
            threshold: d.threshold,
            alertKey: d.key,
          },
        }),
      email:
        d.scope === 'month'
          ? {
              template: AI_CREDITS_ALERT,
              props: {
                threshold: d.threshold,
                workspaceName: name,
                used: fmt(a.monthly.used),
                limit: fmt(a.monthly.limit),
                resetsOn,
                billingUrl: this.links.billing(workspaceId),
              },
              idempotencyKey: d.key,
            }
          : undefined,
    });
  }
}

/** The bell's title and line. Exported for its tests. */
export function bellCopy(
  d: Pick<Due, 'scope' | 'threshold'>,
  a: Allowance,
  workspaceName: string,
  timezone: string,
): { title: string; message: string } {
  if (d.scope === 'day') {
    return d.threshold === 100
      ? {
          title: "Today's AI credits are used up",
          message: `${workspaceName} has used all ${fmt(a.daily.limit)} of today's AI credits. AI pauses until midnight UTC; ${fmt(a.monthly.remaining)} credits are left this month.`,
        }
      : {
          title: "80% of today's AI credits used",
          message: `${workspaceName} has used ${fmt(a.daily.used)} of ${fmt(a.daily.limit)} AI credits today. The daily allowance starts over at midnight UTC.`,
        };
  }
  const until = a.monthly.resetsAt
    ? ` until ${formatDay(a.monthly.resetsAt, timezone)}`
    : '';
  return d.threshold === 100
    ? {
        title: "This month's AI credits are used up",
        message: `${workspaceName} has used all ${fmt(a.monthly.limit)} of this month's AI credits. AI pauses${until}; buy more credits or change plan to carry on.`,
      }
    : {
        title: "80% of this month's AI credits used",
        message: `${workspaceName} has used ${fmt(a.monthly.used)} of ${fmt(a.monthly.limit)} AI credits this month.`,
      };
}
