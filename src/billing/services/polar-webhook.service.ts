import { Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { db } from '../../drizzle/db';
import {
  plans,
  providerSubscriptions,
  subscriptions,
  PROVIDER_ITEM_TYPES,
} from '../../drizzle/schema';
import { BillingEmailService, billingEmailKey } from './billing-email.service';
import {
  isPolarTerminal,
  mapPolarStatus,
} from '../providers/polar-status.util';
import {
  verifyPolarSignature,
  POLAR_WEBHOOK_SECRET_ENV,
} from '../providers/polar-signature.util';
import type { PolarOrder, PolarSubscription } from '../providers/polar.types';
import { PolarAdapter } from '../providers/polar.adapter';
import { rehomeDefault } from './rehome-default.util';
import { applyScheduledDowngradeIfDue } from './scheduled-downgrade.util';
import { grantAddonFromCheckout } from './grant-addon-from-checkout.util';
import { revokeAddon, revokeBasePlan } from './revoke-entitlements.util';
import { isLive } from './provider-subscription.util';
import { SubscriptionLookupService } from './subscription-lookup.service';
import { PaymentAlertsService } from './payment-alerts.service';

const PROVIDER = 'polar' as const;

/**
 * Events that carry a Subscription entity as `data`.
 *
 * `subscription.revoked` and `subscription.canceled` are BOTH here but mean
 * very different things — see the class comment. There is deliberately no
 * `subscription.deleted`: Polar has no such event.
 */
const SUBSCRIPTION_EVENTS = new Set([
  'subscription.created',
  'subscription.active',
  'subscription.updated',
  'subscription.canceled',
  'subscription.uncanceled',
  'subscription.revoked',
  'subscription.past_due',
  'subscription.paused',
  'subscription.resumed',
  'subscription.cycled',
  'subscription.migrated',
]);

/** Events that carry an Order entity as `data`. */
const ORDER_EVENTS = new Set(['order.paid', 'order.refunded']);

/**
 * Polar's envelope. Four fields, not two — `data` IS the entity, with the same
 * schema as the REST GET, so one parser serves both.
 */
interface PolarEnvelope<T = unknown> {
  type?: string;
  timestamp?: string;
  api_version?: string;
  data?: T;
}

/** The provider row an event is about. */
interface Target {
  rowId: number;
  subscriptionId: number;
  /** Read from the ROW, never inferred from a product id. */
  itemType: string;
  isDefault: boolean;
  providerStatus: string | null;
  /** Selected so `isLive` can judge the row as it stood before an event. */
  endsAt: Date | null;
}

/**
 * Polar webhooks.
 *
 * Shaped on `PaddleWebhookService`, and the two hard-won rules carry over
 * unchanged:
 *
 * 1. **Ordering is not guaranteed.** A row already terminal refuses to leave
 *    that state, so a late `subscription.updated` carrying `active` that
 *    overtook a revocation cannot resurrect a dead account, restore its
 *    limits, or re-claim the single `is_default` slot a fresh signup at
 *    another provider may already hold.
 *
 * 2. **Anything that ends a subscription must leave `provider_subscriptions`
 *    telling the truth** — the row written dead AND `is_default` released, or
 *    the account reads as paying while nothing bills it and can never
 *    re-subscribe, because the partial unique index allows exactly one
 *    `is_default` row and a dead one keeps the slot.
 *
 * What is specific to Polar, and each of these is a way to lose money or cut
 * off a paying customer:
 *
 * - **🔥 `canceled` is NOT the end; `revoked` is.** This is the classic Polar
 *   integration bug. `subscription.canceled` means SCHEDULED to end: the
 *   status stays `active`, `cancel_at_period_end` flips true, and the customer
 *   keeps access until `current_period_end`. Only `subscription.revoked` ends
 *   access now. Treating `canceled` as terminal would drop someone to FREE
 *   with three paid weeks left, and `subscription.uncanceled` exists precisely
 *   because they can change their mind.
 *
 * - **`canceled_at` is not a terminal signal either.** Polar's own field doc:
 *   "The subscription might still be active if `cancel_at_period_end` is
 *   `true`." So it is non-null for the whole remaining paid period. Nothing
 *   here reads it to decide access; only `status` does.
 *
 * - **One product per subscription.** An add-on is its own Polar subscription,
 *   so unlike Paddle there is no "items array no longer lists that price"
 *   signal to interpret — each add-on fires its own lifecycle events against
 *   its own row.
 *
 * - **`subscription.active` fires more than once.** Polar: "whether because
 *   it's a new paid subscription or because payment was recovered." So it must
 *   be idempotent, which is why the plan is applied on it rather than only on
 *   a row's creation.
 *
 * - **`order.paid`, not `order.created`, is the money signal.** Polar: "When
 *   you receive this event, the order is fully processed and payment has been
 *   received."
 */
@Injectable()
export class PolarWebhookService {
  private readonly logger = new Logger(PolarWebhookService.name);

  constructor(
    private readonly lookup: SubscriptionLookupService,
    private readonly paymentAlerts: PaymentAlertsService,
    private readonly billingEmail: BillingEmailService,
    private readonly polarAdapter: PolarAdapter,
  ) {}

  // --------------------------------------------------------------- signature

  /**
   * Whether this body really came from Polar.
   *
   * The work is in `polar-signature.util.ts`; this reads the secret and logs.
   * Returns FALSE when the secret is unset — an unsigned, publicly reachable
   * endpoint that mutates billing state is worse than a dropped webhook Polar
   * will retry.
   */
  verifySignature(
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): boolean {
    const result = verifyPolarSignature(
      raw,
      headers,
      process.env[POLAR_WEBHOOK_SECRET_ENV],
    );
    if (!result.ok) {
      if (result.reason === 'no-secret') {
        this.logger.error(
          `${POLAR_WEBHOOK_SECRET_ENV} is not set; rejecting the webhook ` +
            'rather than trusting an unverified body.',
        );
      } else {
        this.logger.warn(`Rejected a Polar webhook: ${result.reason}`);
      }
    }
    return result.ok;
  }

  // ------------------------------------------------------------------ events

  async handleEvent(eventType: string, payload: unknown): Promise<void> {
    const envelope = (payload ?? {}) as PolarEnvelope;

    if (SUBSCRIPTION_EVENTS.has(eventType)) {
      await this.handleSubscription(
        eventType,
        (envelope.data ?? {}) as PolarSubscription,
      );
      return;
    }
    if (ORDER_EVENTS.has(eventType)) {
      await this.handleOrder(eventType, (envelope.data ?? {}) as PolarOrder);
      return;
    }

    this.logger.log(`Ignoring unhandled Polar event ${eventType}`);
  }

  // ----------------------------------------------------------- subscriptions

  private async handleSubscription(
    eventType: string,
    sub: PolarSubscription,
  ): Promise<void> {
    const polarId = strOf(sub.id);
    if (!polarId) {
      this.logger.warn(`${eventType} arrived with no subscription id`);
      return;
    }

    let target = await this.findTarget(polarId);

    /**
     * Which events may CREATE a row.
     *
     * Both `subscription.created` and `subscription.active` can, and that is
     * not belt-and-braces. Polar delivers out of order, so `active` can
     * legitimately arrive first; and `created` fires for a subscription that
     * is not yet paid (`incomplete`), so treating only `created` as the birth
     * would attach a row for a checkout that may never complete, while
     * treating only `active` would miss the creation entirely if `created`
     * landed second and found no row.
     */
    const mayCreate =
      eventType === 'subscription.created' ||
      eventType === 'subscription.active';

    if (!target && mayCreate) {
      target = await this.createRowFromCheckout(polarId, sub);
    }

    /**
     * The plan the checkout bought, applied on EVERY creating event rather
     * than only the one that creates the row.
     *
     * Putting it inside `createRowFromCheckout` looked equivalent on Paddle
     * and was not: that runs only when no row exists yet. Polar delivers
     * at-least-once and out of order, and `subscription.active` fires again on
     * every recovered payment — so a redelivered event finds the row already
     * there, skips the creation, and would skip the plan with it, leaving an
     * account paying for Basic on Free's limits with no way to recover short
     * of editing the database. Writing it here makes the event idempotent in
     * the way Polar's delivery guarantees require.
     *
     * Guarded on a non-terminal status so a replayed `active` cannot re-grant
     * a plan to an account that has since been revoked.
     */
    if (target && mayCreate && !isPolarTerminal(sub.status)) {
      await this.applyPurchasedPlan(target.subscriptionId, sub.metadata ?? {});

      // The ADD-ON half of the same purchase, and it belongs under exactly
      // this guard for exactly the reasons above: idempotent, on every
      // creating event, and never for a terminal status.
      //
      // `applyPurchasedPlan` returns early for anything that is not the base
      // plan, so without this an add-on checkout wrote a provider row and
      // stopped — no `subscription_items`, no limits, while Polar billed the
      // customer monthly. The grant is ABSOLUTE and re-readable, so a
      // redelivery recomputes the same state rather than stacking capacity.
      if (target.itemType !== 'BASE_PLAN') {
        await grantAddonFromCheckout({
          subscriptionId: target.subscriptionId,
          itemType: target.itemType,
          // Polar reports `units` only for a unit-based subscription. An
          // add-on bought as a single unit carries none, and 1 is what it is
          // billing in that case.
          quantity: typeof sub.units === 'number' ? sub.units : 1,
          providerItemId: polarId,
          limits: this.lookup,
        });
      }
    }

    if (!target) {
      this.logger.warn(
        `No Polar provider row for subscription ${polarId} (${eventType}); ` +
          'nothing to update.',
      );
      return;
    }

    await this.applyStatus(target, sub, eventType);

    // Dunning, AFTER the status is written so the alert's `wasPastDue` read
    // and the row both agree about where the account stands.
    //
    // Polar has no `order.payment_failed` event — a declined card surfaces
    // only as `subscription.past_due` — so this is the single place a failed
    // payment can be noticed. Without it a customer's card could fail, Polar
    // could exhaust its retries, and the subscription could be revoked with
    // the account dropping to FREE having been told nothing. That exact gap
    // shipped on the Paddle path.
    if (eventType === 'subscription.past_due') {
      await this.notifyPastDue(target, sub);
    }
  }

  /**
   * The first provider row for a subscription Polar has just created.
   *
   * The account is found through the metadata the checkout set — Polar copies
   * a checkout's metadata onto the resulting subscription, which is the whole
   * reason `createCheckout` puts `user_id` and `workspace_id` there. Nothing
   * is inferred from the email: two accounts can share one, and billing the
   * wrong one is not recoverable by a later event.
   */
  private async createRowFromCheckout(
    polarId: string,
    sub: PolarSubscription,
  ): Promise<Target | null> {
    /**
     * READ AS A STRING ONLY, unlike every other metadata field here.
     *
     * `strOf` deliberately coerces a NUMBER to a string, so that a value
     * Polar's type permits as `string | number` does not orphan a paid
     * subscription — the right trade for `provider_subscription_id`, a
     * `varchar`. It is the wrong one here: `subscriptions.user_id` is `uuid`,
     * so `eq(subscriptions.userId, '12345')` does not simply fail to match,
     * it raises Postgres 22P02 `invalid input syntax for type uuid`. With no
     * try/catch anywhere in `handleSubscription` that escapes as a 500 AFTER
     * the money moved, and Polar retries it five times into the same shared
     * endpoint's ten-failure auto-disable budget — one malformed delivery
     * breaking webhooks for every other customer.
     *
     * A numeric `user_id` cannot name an account either way, since no uuid
     * column can hold one. The choice is between orphaned quietly with an
     * error a human can act on, and orphaned while taking the endpoint down.
     *
     * NOT a uuid-shape check: the id's FORMAT is the database's business, and
     * a regex here would duplicate it. Only the coercion is refused.
     */
    const rawUserId = sub.metadata?.['user_id'];
    if (rawUserId !== undefined && typeof rawUserId !== 'string') {
      this.logger.error(
        `REFUSING Polar subscription ${polarId}: metadata user_id is a ` +
          `${typeof rawUserId}, not a string, so it cannot name an account ` +
          'without risking a uuid parse error. Nothing has been attached.',
      );
      return null;
    }

    const userId = strOf(rawUserId);
    if (!userId) {
      this.logger.warn(
        `Polar subscription ${polarId} carries no user_id in metadata; ` +
          'cannot attach it to an account.',
      );
      return null;
    }

    /**
     * THE ACCOUNT BOUNDARY, and metadata cannot be it.
     *
     * `metadata` is set by whoever OPENS the checkout, and Polar's checkout
     * API is public: a paying customer can create their own checkout naming
     * ANOTHER account's uuid, pay for our cheapest product, and have Polar
     * deliver a genuinely signed `subscription.created` for that account.
     * This method is the only place a Polar subscription is bound to one of
     * ours, so trusting metadata here handed an attacker the victim's
     * `plan_code`, their `workspace_usage` limits on every workspace they
     * own, and — once `rehomeDefault` moved `is_default` to the attacker's
     * row — their cancel and plan-change paths. Cancelling the attacker's own
     * product would then drop the VICTIM to FREE.
     *
     * `customer.external_id` is the same claim made by POLAR rather than by
     * the payload's author: it holds what `createCheckout` sent as
     * `external_customer_id`, it is unique per organization, and the spec says
     * "Once set, it can't be updated."
     *
     * FAIL CLOSED — absent is refused, not waved through.
     *
     * This guard was first written to refuse only a DISAGREEING id, on the
     * reasoning that Polar does not mark `external_id` required and a
     * dashboard-created subscription carries none. That ignored who controls
     * the field: Polar's public `CheckoutProductsCreate` requires only
     * `products` and accepts BOTH `external_customer_id` (nullable) AND
     * `metadata` from the client. An attacker therefore just OMITS the
     * external id while forging the metadata, and a gate that an attacker can
     * switch off by leaving a field out is not a gate.
     *
     * Failing closed costs legitimate traffic nothing: both `v1/checkouts/`
     * calls in `polar.adapter.ts` send `external_customer_id: userId`, and
     * Polar upserts on it ("Otherwise, a new customer will be created with
     * this external ID set"), so every subscription born from our flow
     * carries it. A subscription created by hand in the Polar dashboard now
     * needs an admin path instead of automatic attachment — the right place
     * for a decision no payload can authenticate.
     */
    const externalId = strOf(sub.customer?.external_id);
    if (externalId !== userId) {
      this.logger.error(
        `REFUSING Polar subscription ${polarId}: its customer reports ` +
          `external_id ${externalId ?? 'NONE'} but the checkout metadata ` +
          `names ${userId}. The subscription has NOT been attached to any ` +
          'account.',
      );
      return null;
    }

    const ours = (await db
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(eq(subscriptions.userId, userId))) as { id: number }[];
    const subscriptionId = ours[0]?.id;
    if (!subscriptionId) {
      this.logger.warn(
        `No subscription row for user ${userId} (Polar ${polarId}).`,
      );
      return null;
    }

    // The item type comes from the checkout's own metadata rather than being
    // assumed to be BASE_PLAN: at Polar an add-on is a separate subscription
    // that arrives through this same path, so assuming the base plan would
    // overwrite the plan row with an add-on's id and leave the account's real
    // plan pointing at the wrong product.
    /**
     * VALIDATED against our own list, not trusted and not defaulted.
     *
     * `item_type` shares the forgeable metadata with `user_id`, and unlike
     * `plan_code` (checked against the `plans` table below) nothing checked
     * it. Two consequences, both reachable with the attacker's OWN account,
     * so the identity guard above does not cover them:
     *
     * - The grant looks this string up in `PURCHASED_CAPACITY_COLUMN`, so
     *   `EXTRA_AI_TOKENS` on the CHEAPEST product writes that many credits.
     *   The missing `addon_pricing` row is deliberately non-fatal there — the
     *   right call for a real purchase, and what makes a forged one free.
     * - The column is `varchar(30) NOT NULL`, so a longer string raises
     *   Postgres 22001 on the INSERT. Nothing in `handleSubscription`
     *   catches, so that is a 500 after the money moved, retried five times,
     *   walking a SHARED endpoint toward its ten-failure auto-disable.
     *
     * Refused rather than defaulted to BASE_PLAN: defaulting would write an
     * add-on's product id over the account's real plan row — the exact bug
     * the comment below was written to prevent.
     */
    const rawItemType = strOf(sub.metadata?.['item_type']);
    if (
      rawItemType &&
      !(PROVIDER_ITEM_TYPES as readonly string[]).includes(rawItemType)
    ) {
      this.logger.error(
        `REFUSING Polar subscription ${polarId}: metadata item_type ` +
          `"${rawItemType.slice(0, 40)}" is not one of ` +
          `${PROVIDER_ITEM_TYPES.join(', ')}. Nothing has been attached.`,
      );
      return null;
    }
    const itemType = rawItemType ?? 'BASE_PLAN';

    // NEVER claimed on the INSERT, for the base plan or anything else.
    //
    // `is_default` names the provider billing the ACCOUNT, and
    // `provider_subscriptions_one_default_idx` is a PARTIAL unique index on
    // `(subscription_id) WHERE is_default` — which the ON CONFLICT target
    // below cannot absorb, because that target is the
    // `(subscription_id, provider, item_type)` constraint. So hardcoding
    // `true` here raises 23505 against a live default held by ANOTHER
    // provider, and the throw escapes as a 500 AFTER Polar has already taken
    // the money. Polar then retries the same event five times, each one
    // failing identically, pushing the endpoint toward the ten-consecutive-
    // failure auto-disable.
    //
    // This is not hypothetical and it is not only an add-on problem: the
    // original comment here anticipated a second ADD-ON claiming the flag,
    // but the account arriving mid-cutover from another provider hits it
    // first. `writeStripeBasePlanRow` carries the same warning from having
    // shipped exactly this bug against a live Lemon Squeezy default, and
    // `LemonSqueezyWebhookService` inserts `false` for the same reason.
    //
    // The claim is delegated to `rehomeDefault` after the write, which takes
    // the flag only when nothing live already holds it.
    const inserted = (await db
      .insert(providerSubscriptions)
      .values({
        subscriptionId,
        provider: PROVIDER,
        itemType,
        providerSubscriptionId: polarId,
        providerCustomerId: strOf(sub.customer_id),
        providerPriceId: strOf(sub.product_id),
        // A seed value only. `applyStatus` runs later in this same event and
        // writes the real `units` Polar reports, so reading them here too
        // would be a second source for one column with no test able to tell
        // the two apart.
        providerQuantity: 1,
        providerStatus: sub.status ?? null,
        isDefault: false,
      })
      .onConflictDoUpdate({
        target: [
          providerSubscriptions.subscriptionId,
          providerSubscriptions.provider,
          providerSubscriptions.itemType,
        ],
        set: {
          providerSubscriptionId: polarId,
          providerCustomerId: strOf(sub.customer_id),
          providerStatus: sub.status ?? null,
          updatedAt: new Date(),
        },
      })
      .returning({
        rowId: providerSubscriptions.id,
        subscriptionId: providerSubscriptions.subscriptionId,
        itemType: providerSubscriptions.itemType,
        isDefault: providerSubscriptions.isDefault,
        providerStatus: providerSubscriptions.providerStatus,
        endsAt: providerSubscriptions.endsAt,
      })) as Target[];

    const row = inserted[0];
    if (!row) return null;

    // AFTER the row exists, never as part of it. Claims `is_default` only
    // when nothing live already holds the slot, so an account still being
    // billed by Lemon Squeezy or Stripe keeps its default on the row that
    // can actually be cancelled, and Polar inherits it when that row lapses.
    // Idempotent, non-throwing and safe under Polar's concurrent, out-of-
    // order redeliveries; it is also what claims the flag in the ordinary
    // case where this is the account's only live row.
    await rehomeDefault({ subscriptionId });

    this.logger.log(
      `Attached Polar subscription ${polarId} (${itemType}) to subscription ` +
        `${subscriptionId} for user ${userId}`,
    );

    // Re-read the flag rather than trusting the INSERT's `false`:
    // `rehomeDefault` may have just claimed it, and callers branch on this
    // value (`applyStatus` and the termination paths both ask whether this
    // row is the account's default).
    const claimed = (await db
      .select({ isDefault: providerSubscriptions.isDefault })
      .from(providerSubscriptions)
      .where(eq(providerSubscriptions.id, row.rowId))) as {
      isDefault: boolean;
    }[];

    return { ...row, isDefault: Boolean(claimed[0]?.isDefault) };
  }

  /**
   * Put the account on the plan its checkout named.
   *
   * The code is read from the subscription's metadata, which we set when
   * creating the checkout — but it arrives back over a public endpoint, so it
   * is validated against the `plans` table before it reaches the column every
   * limit check reads. (Signature verification already proves the body is
   * Polar's; this guards against our own stale or mistyped metadata.)
   *
   * A code we cannot place is logged and skipped rather than thrown. The
   * payment has already happened and the provider row is already written;
   * throwing would 500 a delivery and lose the attachment too, which is
   * strictly worse than an account on the wrong plan that a human can fix.
   */
  private async applyPurchasedPlan(
    subscriptionId: number,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    // Only the base plan sets the account's plan. An add-on's checkout carries
    // its own metadata through this path, and letting it write `plan_code`
    // would be a no-op at best and a wrong plan at worst.
    const itemType = strOf(metadata['item_type']) ?? 'BASE_PLAN';
    if (itemType !== 'BASE_PLAN') return;

    const planCode = strOf(metadata['plan_code']);
    if (!planCode) {
      this.logger.error(
        `Polar checkout for account ${subscriptionId} carried no plan_code; ` +
          'the account keeps its current plan.',
      );
      return;
    }

    const known = (await db
      .select({ code: plans.code })
      .from(plans)
      .where(eq(plans.code, planCode))) as { code: string }[];

    if (known.length === 0) {
      this.logger.error(
        `Polar checkout for account ${subscriptionId} named plan ` +
          `"${planCode}", which is not in the plans table; ignoring it.`,
      );
      return;
    }

    await db
      .update(subscriptions)
      .set({ planCode, updatedAt: new Date() })
      .where(eq(subscriptions.id, subscriptionId));

    // `plan_code` is what the UI shows; `workspace_usage` is what actually
    // GATES. They are separate rows, and on the Paddle path nothing wrote the
    // second one — so the account read "Basic plan" while still holding Free's
    // channel, seat, AI and storage limits, paying for a plan it could not
    // use. Only plan CHANGES and the Stripe webhook refreshed limits; a first
    // purchase through a hosted checkout had no such moment. This is it.
    //
    // Add-ons are zero here on purpose: this is the base plan arriving, and
    // any add-on bought later fans its own limits out through
    // `addon.service`. Passing anything else would count a purchase twice.
    const owner = (await db
      .select({ userId: subscriptions.userId })
      .from(subscriptions)
      .where(eq(subscriptions.id, subscriptionId))) as { userId: string }[];
    const userId = owner[0]?.userId;

    if (userId) {
      await this.lookup.applyLimitsToAllWorkspaces(userId, planCode, {
        extraChannels: 0,
        extraMembers: 0,
        extraWorkspaces: 0,
        extraAiTokens: 0,
      });
    }

    this.logger.log(
      `Account ${subscriptionId} is now on ${planCode} (Polar checkout).`,
    );
  }

  /**
   * Write what the event says, refusing to move a dead row back to life.
   *
   * Two tables: the provider row (what Polar is doing) and our own
   * subscription row (what the customer is entitled to).
   */
  private async applyStatus(
    target: Target,
    sub: PolarSubscription,
    eventType: string,
  ): Promise<void> {
    const status = (sub.status ?? '').toLowerCase();

    // ORDERING IS NOT GUARANTEED. A terminal row must not be revived by a
    // stale event delivered late: a revocation then an `active` arriving out
    // of order would restore the customer's limits and re-claim an
    // `is_default` slot something else may already hold.
    const current = (target.providerStatus ?? '').toLowerCase();

    // Whether the row was still entitling anything BEFORE this event. The
    // plan-ended email keys on it, and it has to be read here: the writes
    // below are what make it false.
    //
    // `isLive` rather than `isPolarTerminal`, which is NOT the same question.
    // `isPolarTerminal` knows only Polar's own vocabulary, but the status a
    // terminated row ends up holding is `expired` — that is what
    // `revokeBasePlan` sweeps every row of the provider to. So a redelivered
    // revocation meets `expired`, which `isPolarTerminal` does not recognise
    // and would have emailed a second time. `isLive` denies both words.
    const wasLive = isLive(target as never);

    if (isPolarTerminal(current) && !isPolarTerminal(status)) {
      this.logger.warn(
        `Ignoring a stale Polar event: provider row ${target.rowId} is ` +
          `already ${current} and the event carries ${status || 'no status'}.`,
      );
      return;
    }

    /**
     * 🔥 The cancel/revoke distinction, and the reason this is not just
     * `isPolarTerminal(status)`.
     *
     * `subscription.canceled` arrives with the status STILL `active` and
     * `cancel_at_period_end: true` — the customer has cancelled but keeps
     * access until the period ends. So the status alone correctly says "not
     * terminal", and that is what we want.
     *
     * `subscription.revoked` is the one that ends access. Polar sets the
     * status to `canceled` on it, so the status alone would usually be
     * enough — but the EVENT is named here as well, because a revocation
     * whose payload status had not yet flipped would otherwise be read as a
     * mere update and leave a revoked customer fully entitled.
     */
    const terminal =
      eventType === 'subscription.revoked' || isPolarTerminal(status);

    // (a) the provider row. On termination `is_default` is RELEASED, so the
    // single slot the partial unique index allows is free for whatever bills
    // this account next. A `paused` or `past_due` row KEEPS it: Polar is still
    // this account's provider.
    const patch: Record<string, unknown> = {
      // `expired` rather than Polar's own word when terminal.
      //
      // `isLive` is a DENY-LIST that fails OPEN, and it does not know Polar's
      // `trial_ended` — so a row left holding that word would read as STILL
      // BILLING, keeping the account's `is_default` slot and making a later
      // real signup raise 23505 after the money had been taken. `expired` is
      // a word every liveness check already denies. One spelling per fact.
      providerStatus: terminal ? 'expired' : (sub.status ?? null),
      renewsAt: dateOf(sub.current_period_end),
      updatedAt: new Date(),
    };
    if (sub.product_id) patch.providerPriceId = sub.product_id;

    // The quantity Polar bills, taken from Polar.
    //
    // `changeAddonQuantity` writes this column optimistically, and on a
    // DECREASE that write is a guess: `proration_behavior: 'next_period'`
    // leaves the live `units` alone and records the cut as
    // `pending_update.units` to apply at the period end (verified against the
    // sandbox API). Since `providerQuantity` is the ONLY thing the adapter
    // reads to decide whether the next change is a raise or a cut, a
    // prematurely lowered number makes the next raise bill as a cut — which
    // bills nothing, and hands out capacity for free.
    //
    // GUARDED, not written unconditionally. `units` is null for every
    // non-unit subscription, the base plan included, so assigning it blindly
    // would wipe a real add-on quantity on any unrelated lifecycle event —
    // the same shape of bug as clearing `trial_end` above.
    if (typeof sub.units === 'number') patch.providerQuantity = sub.units;

    if (terminal) {
      patch.isDefault = false;
      patch.renewsAt = null;
      patch.endsAt =
        dateOf(sub.ended_at) ?? dateOf(sub.canceled_at) ?? new Date();
    } else if (sub.cancel_at_period_end) {
      // Cancelled but still running: record when it ends. Our own row's
      // `cancelAtPeriodEnd` is set below from the same flag.
      patch.endsAt =
        dateOf(sub.ends_at) ?? dateOf(sub.current_period_end) ?? null;
    } else {
      // Un-cancelled (`subscription.uncanceled`), or simply still running:
      // clear a previously recorded end date, or a row that changed its mind
      // keeps an `ends_at` in the past and reads as expired to `isLive`.
      patch.endsAt = null;
    }

    await db
      .update(providerSubscriptions)
      .set(patch)
      .where(eq(providerSubscriptions.id, target.rowId));

    // AN ADD-ON STOPS HERE. Everything below belongs to the base plan.
    //
    // This branch is the one structural difference from `paddle-webhook.
    // service.ts`, and leaving it out was a real bug: Polar gives EVERY
    // product its own subscription, so `findTarget` deliberately does NOT
    // filter `itemType` the way Paddle's does (Paddle keeps one row for the
    // whole account, so its `target` is always the base plan and the
    // unguarded `revokeBasePlan` below is safe there). Here an add-on row
    // reaches that same call — and `revokeBasePlan` sweeps by
    // (subscription, provider) with no item-type filter, so ONE cancelled
    // add-on marked every Polar row of the account `expired`, reset a paying
    // customer to FREE limits, and left zero `is_default` rows while Polar
    // was still billing them. `plan-change.service.ts` then reads
    // `hasLiveBasePlan` as false and opens a SECOND subscription.
    //
    // `lemonsqueezy-webhook.service.ts` is the precedent and has the same
    // shape, for the same reason: it is the other provider that gives an
    // add-on its own row.
    if (target.itemType !== 'BASE_PLAN') {
      if (terminal) {
        // The flag has just been released off a dead add-on row. Re-home it
        // BEFORE anything else looks for an heir: unlike the base-plan path
        // below there is no `revokeBasePlan` here to mark siblings dead
        // first, and a live base plan is exactly who should inherit.
        if (target.isDefault) {
          await rehomeDefault({
            subscriptionId: target.subscriptionId,
            excludeRowId: target.rowId,
          });
        }

        // An add-on that has genuinely ended stops entitling anything. Its
        // `subscription_items` row is what the rest of the app reads for
        // quantities, so leaving it would keep granting capacity nobody pays
        // for. `revokeAddon` is scoped to ONE item type and re-applies the
        // surviving plan's limits itself.
        await revokeAddon({
          subscriptionId: target.subscriptionId,
          itemType: target.itemType,
          limits: this.lookup,
        });
        return;
      }

      // STILL LIVE: re-grant from the quantity POLAR reports it is billing.
      //
      // This is the half that makes a deferred decrease land. `removeAddon`
      // deliberately leaves `subscription_items.quantity` and
      // `extra*Purchased` alone when the provider defers the cut
      // (`defersAddonDecrease`), because Polar goes on billing the OLD units
      // until the period ends. Without this call nothing would ever apply the
      // reduction: the customer would keep the capacity for free, which is a
      // worse bug than the premature cut it replaced.
      //
      // Driven by `sub.units`, never by a number of ours. On the renewal that
      // applies the cut, Polar's payload reports the NEW units, and
      // `grantAddonFromCheckout` writes capacity ABSOLUTELY from it — so this
      // converges whether the event is the cut itself, a redelivery, or any
      // later lifecycle event. It also self-heals a raise our optimistic
      // write missed.
      //
      // GUARDED on a numeric `units`: it is null for every non-unit
      // subscription, and a missing value must not be read as a quantity.
      if (typeof sub.units === 'number' && sub.units >= 1) {
        await grantAddonFromCheckout({
          subscriptionId: target.subscriptionId,
          itemType: target.itemType,
          quantity: sub.units,
          providerItemId: sub.id ?? null,
          limits: this.lookup,
        });
      }
      return;
    }

    // (b) our own subscription row.
    //
    // Read the plan BEFORE the write below, which replaces it with 'FREE':
    // the email names the plan that ENDED, and after the write there is
    // nothing left to say was lost. `webhook.service.ts` keeps the same
    // `endedPlanCode` for the same reason.
    const endedPlanCode = terminal
      ? ((
          (await db
            .select({ planCode: subscriptions.planCode })
            .from(subscriptions)
            .where(eq(subscriptions.id, target.subscriptionId))) as {
            planCode: string | null;
          }[]
        )[0]?.planCode ?? null)
      : null;

    // The pending downgrade, read BEFORE the patch below for the same reason
    // `endedPlanCode` is: `applyScheduledDowngradeIfDue` needs the schedule as
    // it stood when the event arrived, and a later read would see whatever
    // this handler has already written.
    const scheduled = terminal
      ? null
      : ((
          (await db
            .select({
              id: subscriptions.id,
              userId: subscriptions.userId,
              scheduledPlanCode: subscriptions.scheduledPlanCode,
              scheduledChangeAt: subscriptions.scheduledChangeAt,
            })
            .from(subscriptions)
            .where(eq(subscriptions.id, target.subscriptionId))) as {
            id: number;
            userId: string;
            scheduledPlanCode: string | null;
            scheduledChangeAt: Date | null;
          }[]
        )[0] ?? null);

    // Only the base plan moves the ACCOUNT's status. An add-on is its own
    // Polar subscription here, and letting its lifecycle write
    // `subscriptions.status` would let one cancelled add-on mark the whole
    // account cancelled.
    if (target.itemType === 'BASE_PLAN') {
      const mapped = mapPolarStatus(sub.status, sub.cancel_at_period_end);
      const subPatch: Record<string, unknown> = {
        status: terminal ? 'canceled' : mapped.status,
        cancelAtPeriodEnd: mapped.cancelAtPeriodEnd,
        updatedAt: new Date(),
      };
      const periodEnd = dateOf(sub.current_period_end);
      if (periodEnd) subPatch.currentPeriodEnd = periodEnd;

      // The trial end, which `TrialEndingCron` is the only reader of.
      //
      // It filters on `subscriptions.trial_end` (`> now` and `<= now + 3
      // days`), so a subscription that never records one is invisible to the
      // sweep: no warning mail, then a charge. Nothing wrote this column on
      // the Paddle path at all until it was found in review.
      //
      // Written only when the event actually carries a date. Polar clears
      // `trial_end` once a trial is over and `subscription.updated` fires for
      // reasons of its own, so clearing the column on an event that merely
      // omits it would erase the date before the sweep next ran: the same
      // outage by a different route.
      const trialEnd = dateOf(sub.trial_end);
      if (trialEnd) subPatch.trialEnd = trialEnd;

      if (terminal) {
        subPatch.planCode = 'FREE';
        subPatch.cancelAtPeriodEnd = false;
        subPatch.scheduledPlanCode = null;
        subPatch.scheduledChangeAt = null;
        subPatch.canceledAt = new Date();
      }

      await db
        .update(subscriptions)
        .set(subPatch)
        .where(eq(subscriptions.id, target.subscriptionId));

      // A paid->paid downgrade scheduled by `plan-change.service.ts` is
      // APPLIED here, when the renewal event rolls the period over. Polar
      // defers the product swap itself (`proration_behavior: 'next_period'`
      // leaves a `pending_update` and keeps billing the old product until
      // `applies_at`), so this event is the first moment the cheaper plan is
      // real. Runs AFTER the patch above so `currentPeriodEnd` is already the
      // new period's, and never on a terminal event — cancellation owns that
      // path and revokes the add-ons with it.
      if (scheduled) {
        await applyScheduledDowngradeIfDue({
          existing: scheduled,
          newPeriodStart: dateOf(sub.current_period_start),
          limits: this.lookup,
        });
      }
    }

    if (terminal) {
      // STOP BILLING THE ADD-ONS AT POLAR, before our own rows are touched.
      //
      // Each add-on is its own Polar subscription, and a revocation that
      // originates AT POLAR — dunning after a card fails, which is the common
      // case — ends only the base plan. `revokeBasePlan` below then marks our
      // add-on rows `expired`, so the app stops showing them while Polar goes
      // on charging for them every month, with no in-app route left to stop
      // it. The in-app cancel path never had this gap (`cancel()` iterates
      // every row); only the provider-originated one did.
      //
      // FIRST, not after: if this process dies midway, our rows still read as
      // live billing, which is what reconciliation needs to find them. Doing
      // it after the revoke could leave rows saying `expired` while Polar
      // still bills — a leak nothing would look for.
      //
      // `cancelAddonsAtProvider` never throws; a webhook 500 here would be
      // retried by Polar and eventually disable the shared endpoint.
      await this.polarAdapter.cancelAddonsAtProvider(target.subscriptionId);

      await revokeBasePlan({
        provider: PROVIDER,
        subscriptionId: target.subscriptionId,
        limits: this.lookup,
      });

      // AFTER `revokeBasePlan`, never before. That call marks every Polar
      // sibling row dead, so `rehomeDefault`'s liveness filter rejects them
      // all and only a genuinely live row at ANOTHER provider can inherit.
      // Running it first would hand the flag to a row this same call is about
      // to kill — and a cutover account whose Polar plan lapses after the
      // customer moved elsewhere would otherwise be left with zero defaults
      // while something actively bills it.
      if (target.isDefault) {
        await rehomeDefault({
          subscriptionId: target.subscriptionId,
          excludeRowId: target.rowId,
        });
      }

      // Last, because it is the only step here that is not a billing write:
      // everything above has to land even when the mail does not.
      await this.emailPlanEnded(target, sub, wasLive, endedPlanCode);
    }
  }

  /**
   * Tell the customer their plan ended and they are back on Free.
   *
   * Three things decide whether it goes out, and all three are load-bearing:
   *
   * - **The plan that ENDED, not the one we just wrote.** `applyStatus`
   *   overwrites `plan_code` with 'FREE' as it terminates, so `endedPlanCode`
   *   is captured before that write and passed in.
   * - **Nothing ended for an account already on FREE.** A never-paying
   *   account, or one an earlier delivery already reset, has nothing to be
   *   told.
   * - **A redelivered terminal event emails once.** The stale-event guard at
   *   the top of `applyStatus` does NOT cover this: it only returns early
   *   when a terminal ROW meets a non-terminal EVENT, so a revocation
   *   arriving twice runs the whole method both times. `wasLive` is the
   *   liveness of the row BEFORE this event, so a second delivery — which
   *   finds a row the first one already killed — says nothing.
   *
   * Failures are swallowed: the webhook must answer 2xx within Polar's ten
   * seconds or the event is retried, and ten consecutive failed events
   * DISABLE the endpoint entirely.
   */
  private async emailPlanEnded(
    target: Target,
    sub: PolarSubscription,
    wasLive: boolean,
    endedPlanCode: string | null,
  ): Promise<void> {
    try {
      if (target.itemType !== 'BASE_PLAN') return;
      if (!wasLive) return;
      if (!endedPlanCode || endedPlanCode === 'FREE') return;

      const account = await this.accountFor(target.subscriptionId);
      if (!account) return;

      const endedAt = dateOf(sub.ended_at) ?? dateOf(sub.canceled_at);
      await this.billingEmail.planChanged({
        userId: account.userId,
        kind: 'ended',
        fromPlan: await this.billingEmail.planName(endedPlanCode),
        toPlan: 'Free',
        billed: null,
        // Both null on purpose: the plan is already over, so there is no next
        // charge and no end date still to come.
        nextCharge: null,
        endsOn: null,
        dedupeKey: billingEmailKey(
          'plan-changed',
          account.userId,
          'ended',
          strOf(sub.id) ?? String(target.subscriptionId),
          endedAt?.getTime() ?? Date.now(),
        ),
      });
    } catch (error) {
      this.logger.warn(
        `Billing email (plan ended) skipped: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // -------------------------------------------------------------- payments

  /**
   * Order events carry an ORDER, so the provider subscription id is
   * `data.subscription_id` — `data.id` is the order's own id. Reading
   * `data.id` here would look an order id up in the subscription column and
   * silently match nothing.
   *
   * They carry no subscription status, so they never write the provider row's
   * status: `subscription.updated` follows and is the authority for that.
   * What they move is our own dunning state.
   *
   * `order.paid` is the money-received signal — Polar: "the order is fully
   * processed and payment has been received". There is no `payment_failed`
   * order event; a failure surfaces as `subscription.past_due`, which is
   * handled on the subscription path and is where the dunning email is sent
   * from.
   */
  private async handleOrder(
    eventType: string,
    order: PolarOrder,
  ): Promise<void> {
    const polarId = strOf(order.subscription_id);
    if (!polarId) {
      // A one-off purchase with no subscription. Nothing here concerns it.
      this.logger.log(`${eventType} carries no subscription_id; ignoring.`);
      return;
    }

    const target = await this.findTarget(polarId);
    if (!target) {
      this.logger.warn(
        `No Polar provider row for subscription ${polarId} (${eventType}).`,
      );
      return;
    }

    const refunded = eventType === 'order.refunded';
    // `total_amount` is after discounts AND taxes: what the customer actually
    // paid. Polar exposes seven amount fields and the others under-report.
    const amountMinor = order.total_amount ?? null;
    // Keyed on the ORDER, so a redelivery of the same event alerts once.
    // Polar retries any non-2xx, and `billing_payment_alerts` claims this key
    // atomically — without it a retry storm is an email storm.
    const alertKey = `${PROVIDER}:${refunded ? 'refunded' : 'paid'}:${order.id}`;

    const account = await this.accountFor(target.subscriptionId);
    // Read BEFORE the write: `wasPastDue` is the recovery alert's evidence
    // that there was something to recover from, and the write below is what
    // destroys it.
    const wasPastDue = account?.status === 'past_due';

    // A successful payment clears dunning. Only on the base plan: an add-on
    // order paying does not make the account's plan active.
    if (!refunded && target.itemType === 'BASE_PLAN' && wasPastDue) {
      await db
        .update(subscriptions)
        .set({ status: 'active', updatedAt: new Date() })
        .where(eq(subscriptions.id, target.subscriptionId));
    }

    if (!account) return;

    try {
      if (refunded) {
        // Logged, not alerted: a refund is usually something we did on
        // purpose, and `payment-alerts.service` has no vocabulary for it.
        // Telling a customer their refund "failed" would be worse than
        // silence.
        this.logger.log(
          `Polar refunded order ${order.id} on subscription ` +
            `${target.subscriptionId} (${amountMinor ?? 'unknown'} minor units).`,
        );
        return;
      }

      await this.paymentAlerts.paymentSucceeded({
        userId: account.userId,
        provider: PROVIDER,
        alertKey,
        amountMinor,
        planCode: account.planCode,
        wasPastDue,
      });
    } catch (error) {
      // The webhook must answer 2xx whatever happens to an alert: a 500 here
      // is a Polar retry of an event already applied, and ten consecutive
      // failed events disable the endpoint.
      this.logger.warn(
        `Polar payment alert (${eventType}) skipped: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * The payment-failed alert and email, sent from the subscription path.
   *
   * Polar has no `order.payment_failed`: a failed charge surfaces as
   * `subscription.past_due`. So this is reached from `applyStatus`'s caller
   * rather than from an order event — which is why it takes the subscription.
   *
   * The EMAIL is mandatory and separate from the in-app alert.
   * `payment-alerts.service` says so in its own words: the alert rings a bell
   * and is conditional on the user's `billing_alert` preference; the email is
   * not, because a customer whose card declined has to find out even when
   * they are not logged in — which is the normal case during a dunning retry
   * window.
   */
  private async notifyPastDue(
    target: Target,
    sub: PolarSubscription,
  ): Promise<void> {
    if (target.itemType !== 'BASE_PLAN') return;

    const account = await this.accountFor(target.subscriptionId);
    if (!account) return;

    // Keyed on the subscription plus the period, so one dunning cycle alerts
    // once however many times Polar redelivers `past_due`.
    const alertKey =
      `${PROVIDER}:failed:${strOf(sub.id) ?? target.subscriptionId}:` +
      `${dateOf(sub.current_period_end)?.getTime() ?? 0}`;

    try {
      await this.paymentAlerts.paymentFailed({
        userId: account.userId,
        provider: PROVIDER,
        alertKey,
        amountMinor: sub.amount ?? null,
        // Polar does not put the declined card in the payload, so the alert
        // falls back to the account's saved default rather than naming a card
        // we are guessing at.
        card: null,
        reason: null,
      });

      await this.billingEmail.paymentFailed({
        userId: account.userId,
        planName: await this.billingEmail.planName(account.planCode ?? 'FREE'),
        amountCents: sub.amount ?? 0,
        currency: (sub.currency ?? 'usd').toLowerCase(),
        cardLast4: null,
        cardBrand: null,
        reason: null,
        nextAttempt: null,
        dedupeKey: billingEmailKey('payment-failed', PROVIDER, alertKey, 0),
      });
    } catch (error) {
      this.logger.warn(
        `Polar dunning notice skipped: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // ---------------------------------------------------------------- helpers

  /**
   * The provider row for a Polar subscription id.
   *
   * NOT scoped to BASE_PLAN, unlike the Paddle version. There, every row of an
   * account shares one Paddle subscription id, so the base plan had to be
   * named to pick one. Here each row has its own id, so the id alone
   * identifies exactly one row — and filtering on BASE_PLAN would make every
   * add-on's events find nothing.
   */
  private async findTarget(polarId: string): Promise<Target | null> {
    const rows = (await db
      .select({
        rowId: providerSubscriptions.id,
        subscriptionId: providerSubscriptions.subscriptionId,
        itemType: providerSubscriptions.itemType,
        isDefault: providerSubscriptions.isDefault,
        providerStatus: providerSubscriptions.providerStatus,
        endsAt: providerSubscriptions.endsAt,
      })
      .from(providerSubscriptions)
      .where(
        and(
          eq(providerSubscriptions.provider, PROVIDER),
          eq(providerSubscriptions.providerSubscriptionId, polarId),
        ),
      )) as Target[];

    return rows[0] ?? null;
  }

  /** The billing owner, and the dunning state an alert needs. */
  private async accountFor(subscriptionId: number): Promise<{
    userId: string;
    status: string | null;
    planCode: string | null;
  } | null> {
    const rows = (await db
      .select({
        userId: subscriptions.userId,
        status: subscriptions.status,
        planCode: subscriptions.planCode,
      })
      .from(subscriptions)
      .where(eq(subscriptions.id, subscriptionId))) as {
      userId: string;
      status: string | null;
      planCode: string | null;
    }[];

    return rows[0] ?? null;
  }
}

/**
 * A string value, or null.
 *
 * Narrowed to primitives on purpose: a bare `String(value)` turns an object
 * into the literal `'[object Object]'`, which would then be written into
 * `provider_subscription_id` and looked up by later webhooks as a real id — a
 * lookup that silently matches nothing, or collides with another account that
 * suffered the same coercion.
 *
 * Numbers are accepted because Polar's metadata values come back as
 * `string | number | boolean`: a `workspace_id` we sent as a string is
 * documented to return as one, but the type permits a number and a silent
 * null here would orphan the subscription from its account.
 */
function strOf(value: unknown): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function dateOf(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}
