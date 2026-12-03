import { Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { db } from '../../drizzle/db';
import {
  addonPricing,
  subscriptionItems,
  subscriptions,
  workspace,
  workspaceUsage,
} from '../../drizzle/schema';
import { liveWorkspaces } from '../../posts/soft-delete/soft-delete';
import { LimitsApplier } from './revoke-entitlements.util';
import { pickPrimaryWorkspaceId, WorkspaceRef } from './usage-fanout.util';

/**
 * Which `workspace_usage` column records each add-on's purchased capacity.
 *
 * EXTRA_WORKSPACE is absent deliberately: it changes `maxWorkspaces`, which is
 * computed live from plan + items and never materialized into a usage row.
 * `addon.service.updateUsageLimitsForAddon` returns early for it for the same
 * reason.
 */
const PURCHASED_COLUMN: Record<string, string> = {
  EXTRA_CHANNEL: 'extraChannelsPurchased',
  EXTRA_MEMBER: 'extraMembersPurchased',
  EXTRA_AI_TOKENS: 'extraAiTokensPurchased',
};

const logger = new Logger('GrantAddonFromCheckout');

/**
 * Write the bookkeeping row and apply the limits for an add-on bought through
 * a HOSTED CHECKOUT, then fan the new capacity out to every workspace.
 *
 * THIS EXISTS BECAUSE TWO SIDES EACH DEFERRED TO THE OTHER AND NOBODY WROTE
 * THE ROW — the customer paid and got nothing.
 *
 * At Polar (and Lemon Squeezy) a first add-on purchase cannot complete through
 * the API: the add-on is its own subscription, so `purchaseAddon` returns
 * `checkout_required` and `addon.service` deliberately stops short —
 *
 *   "Nothing has been bought yet: return the url so the frontend can redirect,
 *    and leave limits and bookkeeping to the webhook that fires once the
 *    customer pays. Writing limits here would grant the add-on to someone who
 *    may never complete checkout."
 *
 * That is correct. But the webhook it hands off to wrote only
 * `provider_subscriptions`: `applyPurchasedPlan` returns early on
 * `itemType !== 'BASE_PLAN'`, and the BASE_PLAN limits call passes
 * `extraChannels: 0` on the stated assumption that "any add-on bought later
 * fans its own limits out through addon.service" — which, for a checkout, is
 * exactly the path that just declined to.
 *
 * `getAddonQuantities` reads `subscription_items`, and that is what every
 * limit check and `applyLimitsToAllWorkspaces` derive capacity from. So an
 * add-on that arrives by checkout left that table empty: the provider billed
 * the customer every month while the account kept its plan's bare allowance.
 *
 * Confirmed on production before this was written: a live EXTRA_CHANNEL row in
 * `provider_subscriptions` with two paid Polar orders behind it, while the
 * billing overview still reported BASIC's plain `channels: {limit: 5}`.
 *
 * NEVER THROWS. Every caller is a webhook handler running after the provider
 * has already taken the money. A throw would turn a missed grant into a 500,
 * which the provider retries — Polar five times, then it disables the endpoint
 * after ten consecutive failures. A failed grant is recoverable by a human; a
 * disabled endpoint silently breaks every future event for every customer.
 */
export async function grantAddonFromCheckout(input: {
  subscriptionId: number;
  itemType: string;
  /** Units the provider reports it is billing. */
  quantity: number;
  /** The provider's own price/product reference, for the bookkeeping row. */
  providerItemId: string | null;
  limits: LimitsApplier;
}): Promise<void> {
  const { subscriptionId, itemType, quantity, providerItemId, limits } = input;

  try {
    if (itemType === 'BASE_PLAN') return;
    // A non-positive quantity would write a row that grants nothing and would
    // make the NEXT quantity change read a nonsense direction.
    if (!(quantity >= 1)) {
      logger.error(
        `Add-on ${itemType} for subscription ${subscriptionId} reported ` +
          `quantity ${quantity}; refusing to write a bookkeeping row.`,
      );
      return;
    }

    const subRows = (await db
      .select({
        userId: subscriptions.userId,
        planCode: subscriptions.planCode,
      })
      .from(subscriptions)
      .where(eq(subscriptions.id, subscriptionId))
      .limit(1)) as { userId: string; planCode: string }[];

    const account = subRows[0];
    if (!account) {
      logger.error(
        `No subscription ${subscriptionId} for add-on ${itemType}; the ` +
          'capacity was paid for and cannot be granted.',
      );
      return;
    }

    // The unit price is read from OUR catalogue rather than from the event:
    // `subscription_items.unit_price_cents` is what the UI totals, and taking
    // it from the provider's amount would fold tax and proration into a figure
    // the customer reads back as the add-on's price.
    const priceRows = (await db
      .select({
        pricePerUnitCents: addonPricing.pricePerUnitCents,
        stripePriceId: addonPricing.stripePriceId,
        unitsPerQuantity: addonPricing.unitsPerQuantity,
      })
      .from(addonPricing)
      .where(
        and(
          eq(addonPricing.planCode, account.planCode),
          eq(addonPricing.addonType, itemType),
        ),
      )
      .limit(1)) as {
      pricePerUnitCents: number;
      stripePriceId: string | null;
      unitsPerQuantity: number;
    }[];

    const price = priceRows[0];

    // Coerced to '' because `addon_pricing.stripe_price_id` is NULLABLE while
    // `subscription_items.stripe_price_id` is NOT NULL — for a non-Stripe
    // add-on the source really is null, and this insert runs AFTER the money
    // moved, so a NOT NULL violation here would take the payment and then 500.
    // Matches `addon.service.ts` and `plan-change.service.ts`.
    const stripePriceId = price?.stripePriceId ?? '';

    const existing = (await db
      .select({ id: subscriptionItems.id })
      .from(subscriptionItems)
      .where(
        and(
          eq(subscriptionItems.subscriptionId, subscriptionId),
          eq(subscriptionItems.itemType, itemType),
        ),
      )
      .limit(1)) as { id: number }[];

    // ABSOLUTE, not additive, in both branches. The quantity is what the
    // provider says it is now billing, so adding to a row left over from an
    // earlier purchase would double-count a redelivered event — and Polar
    // redelivers freely and out of order.
    if (existing[0]) {
      await db
        .update(subscriptionItems)
        .set({
          quantity,
          unitPriceCents: price?.pricePerUnitCents ?? 0,
          updatedAt: new Date(),
        })
        .where(eq(subscriptionItems.id, existing[0].id));
    } else {
      await db.insert(subscriptionItems).values({
        subscriptionId,
        stripeSubscriptionItemId: providerItemId,
        itemType,
        stripePriceId,
        quantity,
        unitPriceCents: price?.pricePerUnitCents ?? 0,
      } as typeof subscriptionItems.$inferInsert);
    }

    if (!price) {
      // The row is still written: the customer IS being billed, and the
      // capacity they paid for must follow even if our catalogue is missing a
      // price for this plan/add-on pair. Only the money figure is unknown.
      logger.error(
        `No addon_pricing row for ${account.planCode}/${itemType}; wrote the ` +
          'bookkeeping row with a zero unit price so the capacity still lands.',
      );
    }

    // THE SECOND COLUMN, and the one a mocked limits applier cannot prove.
    //
    // `workspace_usage` splits capacity in two: `channelsLimit`/`membersLimit`/
    // `aiTokensLimit` hold the PLAN's base allowance, and `extra*Purchased`
    // holds what was bought. The fan-out below writes only the first half —
    // `resolveWorkspaceLimits` returns base limits and documents that it
    // "deliberately EXCLUDE[s] purchased add-ons", because eight readers add
    // the two together (`usage.service.ts:131`, `ai-token.service.ts:248`, …).
    //
    // So without this write the item row existed, the applier ran, and the
    // customer still had their bare plan allowance.
    // `revoke-entitlements.util.ts` states the invariant from the other
    // direction: "these three columns are the only record of purchased
    // capacity".
    //
    // Written on the PRIMARY workspace alone, matching both
    // `addon.service.updateUsageLimitsForAddon` and `resolveWorkspaceLimits`,
    // which grant channels and seats to the primary workspace only. Writing
    // every row would multiply one purchase across the account's workspaces.
    const column = PURCHASED_COLUMN[itemType];
    if (column) {
      const owned = (await db
        .select({ id: workspace.id, createdAt: workspace.createdAt })
        .from(workspace)
        .where(and(eq(workspace.ownerId, account.userId), liveWorkspaces()))
        .orderBy(workspace.createdAt, workspace.id)) as WorkspaceRef[];

      const primaryId = pickPrimaryWorkspaceId(owned);

      if (!primaryId) {
        logger.error(
          `Subscription ${subscriptionId} bought ${itemType} but user ` +
            `${account.userId} owns no live workspace, so the purchased capacity has ` +
            'nowhere to land.',
        );
      } else {
        // ABSOLUTE, like the item row above: the quantity is what the provider
        // is billing NOW, so a redelivered event recomputes the same number
        // instead of stacking capacity. An AI-token pack grants
        // `unitsPerQuantity` tokens per unit, not one.
        const units =
          itemType === 'EXTRA_AI_TOKENS'
            ? quantity * (price?.unitsPerQuantity ?? 1)
            : quantity;

        await db
          .update(workspaceUsage)
          .set({ [column]: units, updatedAt: new Date() })
          .where(eq(workspaceUsage.workspaceId, primaryId));
      }
    }

    // Read back from the table rather than adding to what the event carried:
    // the account may hold OTHER add-ons, and passing only this one's units
    // would silently revoke the rest when the fan-out rewrites every usage row.
    const addons = await limits.getAddonQuantities(subscriptionId);
    await limits.applyLimitsToAllWorkspaces(
      account.userId,
      account.planCode,
      addons,
    );

    logger.log(
      `Granted ${itemType} x${quantity} to subscription ${subscriptionId} ` +
        `from a hosted checkout.`,
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(
      `Failed to grant add-on ${itemType} x${quantity} for subscription ` +
        `${subscriptionId}: ${message}. The customer is being BILLED for ` +
        'capacity they do not hold; this needs a human.',
    );
  }
}
