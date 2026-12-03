import { Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { db } from '../../drizzle/db';
import { plans, subscriptions } from '../../drizzle/schema';
import { LimitsApplier } from './revoke-entitlements.util';

const logger = new Logger('ScheduledDowngrade');

/**
 * The immediate price-swap event carries the OLD period start, well before
 * `scheduledChangeAt`; only the renewal event reaches it. A small tolerance
 * absorbs rounding between one period's `end` and the next one's `start`.
 */
const TOLERANCE_MS = 60 * 1000;

/**
 * Apply a pending paid→paid downgrade once the billing period has rolled over
 * to/past `scheduledChangeAt`: flip the plan and the usage limits, then clear
 * the schedule.
 *
 * PROVIDER-AGNOSTIC ON PURPOSE, and that is the whole reason this file exists.
 * This logic lived as a PRIVATE method on `WebhookService` — a Stripe-only
 * service (`import Stripe from 'stripe'`, `upsertInvoiceFromStripe`,
 * `endStripeProviderRows`) — with exactly one caller, inside that service's
 * own `customer.subscription.updated` handler. Meanwhile
 * `plan-change.service.ts` writes `scheduledPlanCode` for EVERY provider
 * through the abstracted `adapter.changePlan(id, code, 'down')`.
 *
 * So a Lemon Squeezy, Paddle or Polar customer who downgraded had the pending
 * change recorded and then NOTHING applied it: the period rolled over, the
 * provider started billing the cheaper plan, and `subscriptions.planCode` kept
 * saying the expensive one. The customer kept PRO limits on a BASIC invoice
 * forever, because `scheduledPlanCode` is only ever cleared on the terminal
 * path (`subPatch.scheduledPlanCode = null` next to `planCode = 'FREE'`) — the
 * three non-Stripe webhooks never reach the apply step at all.
 *
 * Verified against the source before writing this: `planCode` is written in
 * exactly two places in each of the three provider webhooks — from the
 * checkout's `plan_code` metadata, and `'FREE'` on cancellation. Neither is
 * the renewal boundary.
 *
 * DOWNGRADES TO FREE ARE NOT HANDLED HERE. Those arrive as a provider
 * cancellation and are applied by the terminal branch, which also revokes the
 * add-ons. Returning early keeps the two paths from fighting over the same
 * row.
 *
 * NEVER THROWS. Every caller is a webhook handler running after the provider
 * has already moved the money. A throw here would turn a missed plan flip into
 * a 500, and the provider retries that — Polar five times, then it disables
 * the endpoint after ten consecutive failures. A missed apply is self-healing:
 * the next renewal event runs this again, and `scheduledChangeAt` stays in the
 * past so the due check keeps passing.
 */
export async function applyScheduledDowngradeIfDue(input: {
  /** The subscription row as it was read BEFORE this event's own writes. */
  existing: {
    id: number;
    userId: string;
    scheduledPlanCode: string | null;
    scheduledChangeAt: Date | null;
  };
  /** The period start the provider reports on this event. */
  newPeriodStart: Date | null;
  limits: LimitsApplier;
}): Promise<void> {
  const { existing, newPeriodStart, limits } = input;
  const { scheduledPlanCode, scheduledChangeAt } = existing;

  try {
    if (!scheduledPlanCode || !scheduledChangeAt || !newPeriodStart) return;
    // Handled by the cancellation path, which also takes the add-ons back.
    if (scheduledPlanCode === 'FREE') return;

    if (newPeriodStart.getTime() < scheduledChangeAt.getTime() - TOLERANCE_MS) {
      return;
    }

    const planRows = (await db
      .select({ code: plans.code })
      .from(plans)
      .where(eq(plans.code, scheduledPlanCode))
      .limit(1)) as { code: string }[];

    if (!planRows[0]) {
      logger.error(
        `Scheduled downgrade plan "${scheduledPlanCode}" not found — ` +
          `clearing the schedule for subscription ${existing.id}.`,
      );
      await db
        .update(subscriptions)
        .set({
          scheduledPlanCode: null,
          scheduledChangeAt: null,
          updatedAt: new Date(),
        })
        .where(eq(subscriptions.id, existing.id));
      return;
    }

    await db
      .update(subscriptions)
      .set({
        planCode: scheduledPlanCode,
        scheduledPlanCode: null,
        scheduledChangeAt: null,
        updatedAt: new Date(),
      })
      .where(eq(subscriptions.id, existing.id));

    // The add-ons are read, not zeroed: a downgrade drops the PLAN, and
    // purchased extra capacity is billed separately and survives it. Reading
    // them AFTER the plan write is deliberate — the quantities are unchanged
    // by that write, and taking them from the live rows rather than from the
    // event keeps one source of truth.
    const addons = await limits.getAddonQuantities(existing.id);

    // Every workspace the account owns, never just one: the subscription
    // covers all of them, and writing a single usage row would strand the
    // rest on the OLD, higher limits.
    await limits.applyLimitsToAllWorkspaces(
      existing.userId,
      scheduledPlanCode,
      addons,
    );

    logger.log(
      `Applied scheduled downgrade for user ${existing.userId} -> ` +
        `${scheduledPlanCode} on subscription ${existing.id}.`,
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(
      `Failed to apply the scheduled downgrade for subscription ` +
        `${existing.id} -> ${scheduledPlanCode ?? 'none'}: ${message}. The ` +
        `account keeps its OLD limits while the provider bills the new plan; ` +
        `the next renewal event retries this.`,
    );
  }
}
