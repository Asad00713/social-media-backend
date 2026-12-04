import {
  BadGatewayException,
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import type { DbType } from '../../drizzle/db';
import type { CheckoutReturn } from '../dto/billing.dto';
import { rehomeDefault } from '../services/rehome-default.util';
import {
  providerSubscriptions,
  subscriptions,
  users,
  ProviderItemType,
} from '../../drizzle/schema';
import { CatalogueService } from './catalogue.service';
import { PolarClient, PolarValidationError } from './polar.client';
import { mapPolarOrderStatus } from './polar-status.util';
import type {
  PolarCheckout,
  PolarCustomerSession,
  PolarListResponse,
  PolarOrder,
  PolarProrationBehavior,
  PolarSubscription,
} from './polar.types';
import {
  BillingAddress,
  BillingDetailsRejectedError,
  BillingDetailsUpdate,
  BillingProfile,
  PaymentProviderAdapter,
  PlanChangeDirection,
  PortalIntent,
  PROVIDER_ITEM_ORDER,
  ProviderInvoice,
  PurchaseResult,
} from './payment-provider.interface';

const PROVIDER = 'polar' as const;

/**
 * How a mid-cycle change is billed.
 *
 * Polar's `proration_behavior` is OPTIONAL in the API, and that is a trap
 * rather than a convenience: its own description says "If not provided, will
 * use the default organization setting". So omitting it hands the decision to
 * a toggle in the Polar dashboard — something a person can change without
 * touching this repo, which would silently alter how real customers are billed
 * mid-cycle. Every call here states one.
 *
 * The direction matters, and getting it wrong moves real money. These are the
 * same two rules the Paddle and Lemon Squeezy adapters follow, in Polar's
 * vocabulary:
 *
 * **Taking more** (an upgrade) charges the part of the period still to run —
 * move to Pro on the 15th of a monthly cycle and roughly half the difference
 * is collected now. `invoice` is the value that does this: it raises an
 * invoice immediately for the prorated difference.
 *
 * **Taking less** (a downgrade) bills NOTHING now. The current period was
 * already invoiced at the old price, and `plan-change.service.ts` keeps the
 * customer on that plan until `currentPeriodEnd`. `next_period` defers the
 * change, so no credit is issued for a month the customer goes on using in
 * full. Using `prorate` here would credit back half a month of service they
 * still have — our loss, and a refund nobody asked for.
 */
const PRORATION_UP: PolarProrationBehavior = 'invoice';
const PRORATION_DOWN: PolarProrationBehavior = 'next_period';

/** The subset of a `provider_subscriptions` row this adapter acts on. */
interface ProviderRow {
  id: number;
  itemType: string;
  providerSubscriptionId: string | null;
  providerCustomerId: string | null;
  providerPriceId: string | null;
  provider: string;
  isDefault: boolean;
  providerQuantity?: number | null;
}

/**
 * Polar, expressed as our billing intent.
 *
 * Shaped like `LemonSqueezyAdapter`, not `PaddleAdapter`, and that follows
 * from one verified fact about the provider: a Polar subscription carries
 * exactly ONE product. Its `Subscription` schema has a required, singular
 * `product_id` and no `items` array — while `Order` does have `items`, so the
 * API draws the distinction deliberately. Polar's own docs put it as "each
 * variant is its own product" and "there's no parent product holding several
 * pricing options".
 *
 * So an account on Pro with three add-ons is FOUR Polar subscriptions, and one
 * logical operation ("cancel this account") fans out into N calls that can
 * fail halfway. The two rules that keep a partial failure survivable are
 * inherited from the Lemon Squeezy adapter unchanged:
 *
 *  1. BASE_PLAN is acted on LAST (`PROVIDER_ITEM_ORDER`). If the fan-out
 *     breaks midway the customer still holds the plan that runs their service.
 *     Cancelling it first and then failing would end their access while the
 *     add-ons carried on billing.
 *
 *  2. The database is written after EACH successful call, never batched to the
 *     end. A break midway then leaves the rows telling the truth — two
 *     cancelled, two not — which is what reconciliation needs to repair it.
 *     The error is re-thrown, not swallowed.
 *
 * What Polar gives us that Lemon Squeezy did not:
 *
 * - **Real pause and resume.** Lemon Squeezy has no such endpoint; Polar does.
 *   Note it is period-end only — there is no "pause right now" — and resuming
 *   CHARGES immediately and starts a new period.
 * - **`external_customer_id` upserts.** A checkout can name our user id and
 *   Polar creates or finds the customer itself, so there is no pre-create
 *   lookup dance of the kind `PaddleAdapter.customerIdFor` has to do.
 * - **Cancel vs revoke as separate intents**, so `atPeriodEnd: false` can
 *   actually be honoured rather than logged as unsupported.
 *
 * ADD-ONS ARE IMPLEMENTED. Each one is a separate Polar subscription born at
 * its own hosted checkout — the same fan-out machinery as Lemon Squeezy's —
 * so the account holds one BASE_PLAN subscription plus one per add-on type.
 * This requires the organization's `allow_multiple_subscriptions` to be ON;
 * see `docs/billing/polar-account-settings.md`, where the silent failure that
 * setting produces is written down.
 */
/**
 * The same portal session, opened on another of its pages. The portal's pages
 * are siblings under `/{org}/portal/` and the session token rides in the
 * query, so it is valid on any of them. A URL of any other shape comes back
 * untouched: the overview is a worse landing than the page, never a broken one.
 */
export function polarPortalPage(url: string, page: 'settings'): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const match = /^(.*\/portal)(\/[^/]*)?\/?$/.exec(parsed.pathname);
  if (!match) return url;
  parsed.pathname = `${match[1]}/${page}`;
  return parsed.toString();
}

@Injectable()
export class PolarAdapter implements PaymentProviderAdapter {
  readonly name = PROVIDER;

  /**
   * Polar DEFERS a decrease: `PRORATION_DOWN` is `next_period`, so a lower
   * quantity is parked in `pending_update.units` and the OLD quantity keeps
   * billing until the period ends. `addon.service.removeAddon` reads this and
   * leaves the entitlement in place, so the customer keeps the capacity they
   * are still paying for; the renewal webhook applies the cut.
   */
  readonly defersAddonDecrease = true;

  private readonly logger = new Logger(PolarAdapter.name);

  constructor(
    @Inject(DRIZZLE) private db: DbType,
    private readonly polar: PolarClient,
    private readonly catalogue: CatalogueService,
  ) {}

  // ---------------------------------------------------------------- checkout

  /**
   * The one exception to the provider guard: no `provider_subscriptions` row
   * exists yet for a brand-new signup, so there is nothing to check against.
   *
   * Writes no row. Polar creates the subscription when the customer pays and
   * tells us by webhook, which is where the row appears — the same division of
   * labour as the Paddle adapter.
   */
  async createCheckout(
    userId: string,
    planCode: string,
    workspaceId: string,
    options: { returnTo?: CheckoutReturn } = {},
  ): Promise<{ url: string }> {
    const productId = await this.catalogue.resolveRef(
      PROVIDER,
      planCode,
      'BASE_PLAN',
    );
    const email = await this.emailFor(userId);

    const res = await this.polar.post<PolarCheckout>('v1/checkouts/', {
      // `products`, plural, holding ONE id. This is Polar's only required
      // field and the shape most likely to be guessed wrong: `product_id` and
      // `product_price_id` exist on the RESPONSE but are not accepted here.
      // More than one id would make the checkout a chooser, which is not what
      // a "subscribe to Pro" button means.
      products: [productId],
      // Upserts. Polar: "If a matching customer exists on Polar, the resulting
      // order will be linked to this customer. Otherwise, a new customer will
      // be created with this external ID set." So no pre-create call, and no
      // chance of two customer records splitting one person's history.
      //
      // The USER ID, never the email: Polar states `external_id` "can't be
      // updated" once set, and people change their email addresses.
      external_customer_id: userId,
      customer_email: email,
      success_url: this.successUrl(workspaceId, options.returnTo),
      // Read back by the webhook service: this is the only place that knows
      // which workspace asked for the checkout. Polar copies checkout metadata
      // onto the resulting order AND subscription, so it rides through to
      // every renewal without a reverse lookup.
      //
      // Strings on purpose. Polar's metadata values come back as
      // `string | number | boolean`, so a numeric id could return as either
      // type; sending strings makes the webhook's read unambiguous.
      metadata: {
        user_id: userId,
        workspace_id: workspaceId,
        plan_code: planCode,
        item_type: 'BASE_PLAN',
      },
    });

    if (!res?.url) {
      this.logger.error(
        `Polar returned no checkout url for product ${productId}.`,
      );
      throw new InternalServerErrorException(
        'Polar did not return a checkout url.',
      );
    }
    return { url: res.url };
  }

  // -------------------------------------------------------------------- plan

  /**
   * Swap the product on the base-plan subscription.
   *
   * One product per subscription means a plan change is a `product_id` swap
   * rather than an items-array edit, and the add-ons are untouched by
   * construction: they are different subscriptions entirely.
   */
  async changePlan(
    subscriptionId: number,
    newPlanCode: string,
    direction: PlanChangeDirection,
  ): Promise<void> {
    const base = await this.requireRow(subscriptionId, 'BASE_PLAN');
    const polarId = this.subscriptionIdOf(base, subscriptionId, 'change');

    const newProductId = await this.catalogue.resolveRef(
      PROVIDER,
      newPlanCode,
      'BASE_PLAN',
    );

    // Already on it. Sending the swap anyway would raise a proration of zero
    // and emit a `subscription.updated` for a change that did not happen.
    if (base.providerPriceId === newProductId) return;

    await this.polar.patch<PolarSubscription>(`v1/subscriptions/${polarId}`, {
      product_id: newProductId,
      proration_behavior: direction === 'up' ? PRORATION_UP : PRORATION_DOWN,
    });

    // RECORDED ONLY ON AN UPGRADE, and the asymmetry is Polar's, not ours.
    //
    // `PRORATION_UP` is `invoice`, which applies the swap immediately — the
    // response already carries the new product, so our row is simply catching
    // up with a fact.
    //
    // `PRORATION_DOWN` is `next_period`, which DEFERS it. Verified against
    // the sandbox API: the PATCH returns 200, the subscription keeps billing
    // the OLD product, and the swap appears as `pending_update` with
    // `applies_at` set to the period end. Writing `providerPriceId` here
    // would make our row claim a product Polar is not billing yet, and two
    // readers are wrong the moment it does:
    //
    //  - the guard above reads this very column, so a customer whose pending
    //    downgrade has not applied yet would have a SECOND request to the
    //    same plan silently return as "already on it";
    //  - `listInvoices` and the reconciliation diff describe a product the
    //    provider has no record of billing.
    //
    // Nothing is lost by waiting: `handleSubscriptionLifecycle` writes
    // `providerPriceId` from `sub.product_id` on every non-terminal event, so
    // the renewal that actually applies the downgrade records it from the
    // provider's own payload — the one source that cannot be wrong.
    if (direction === 'up') {
      await this.db
        .update(providerSubscriptions)
        .set({ providerPriceId: newProductId, updatedAt: new Date() })
        .where(eq(providerSubscriptions.id, base.id));
    }
  }

  // ----------------------------------------------------------------- add-ons

  /**
   * An add-on the account does not hold yet can only START at a hosted
   * checkout; one it already holds is a quantity change that finishes here.
   *
   * The redirect is not a shortcut — it is the only route Polar offers, and
   * that was established exhaustively rather than assumed. `payment_method_id`
   * is an input in exactly ONE schema in the whole API (`OrderFinalize`) and
   * appears in no checkout or subscription-create body;
   * `default_payment_method_id` is read-only on the customer;
   * `CheckoutConfirmStripe.confirmation_token_id` is a token Stripe.js mints
   * in the BROWSER from card input, not a stored method; and
   * `POST /v1/subscriptions/` says in its own description that it "only allows
   * to create subscription on free products. For paid products, use the
   * checkout flow." So there is no off-session way to start a paid
   * subscription, and a returning customer re-enters their card once per
   * add-on TYPE.
   *
   * What saves this from being as bad as Lemon Squeezy: quantity lives on the
   * subscription as `units`, so only the FIRST extra channel needs a
   * redirect. Going from 3 to 5 is a server-side PATCH that completes
   * immediately — see `changeAddonQuantity`.
   */
  async purchaseAddon(
    subscriptionId: number,
    itemType: ProviderItemType,
    quantity: number,
  ): Promise<PurchaseResult> {
    const existing = await this.findRow(subscriptionId, itemType);

    // Already billing this add-on: raise the units instead of opening a second
    // subscription for the same thing. Without this branch a customer buying a
    // 4th channel would end up with two EXTRA_CHANNEL subscriptions, both
    // billing, and only one recorded in `provider_subscriptions`.
    if (existing?.providerSubscriptionId) {
      await this.changeAddonQuantity(subscriptionId, itemType, quantity);
      return { status: 'completed', quantity };
    }

    const { userId, planCode } = await this.accountOf(subscriptionId);
    const productId = await this.catalogue.resolveRef(
      PROVIDER,
      planCode,
      itemType,
    );
    const email = await this.emailFor(userId);

    const res = await this.polar.post<PolarCheckout>('v1/checkouts/', {
      products: [productId],
      units: quantity,
      external_customer_id: userId,
      customer_email: email,
      // FALSE on both, and neither is paranoia.
      //
      // `allow_trial` DEFAULTS TO TRUE: if an operator ever attaches a trial
      // to an add-on product in the Polar dashboard, every add-on checkout
      // would silently hand out paid capacity for free until someone noticed.
      //
      // `allow_discount_codes` also defaults to TRUE, which would let a
      // customer paste a public launch promo onto an add-on and stack it on
      // top of the tier price.
      allow_trial: false,
      allow_discount_codes: false,
      // No `success_url`, and that is deliberate rather than an omission.
      //
      // `/settings/plans` exists only nested under `/w/:workspaceId`, and
      // this path has no workspace to name: `purchaseAddon` resolves the
      // account from `subscriptions`, which holds a user and a plan but no
      // workspace. Threading one down would change the shared
      // `PaymentProviderAdapter` interface and every adapter with it.
      //
      // So an add-on keeps Polar's own receipt page rather than being sent to
      // a URL that would 404 — which is what guessing a workspace here would
      // produce. `LemonSqueezyAdapter.returnUrl` reached the same conclusion
      // and documents it the same way.
      // `item_type` is what tells the webhook this is an ADD-ON rather than a
      // plan. Without it `createRowFromCheckout` defaults to BASE_PLAN and the
      // add-on's product id would overwrite the account's plan row.
      metadata: {
        user_id: userId,
        subscription_id: String(subscriptionId),
        plan_code: planCode,
        item_type: itemType,
      },
    });

    if (!res?.url) {
      this.logger.error(
        `Polar returned no checkout url for add-on product ${productId}.`,
      );
      throw new InternalServerErrorException(
        'Polar did not return a checkout url.',
      );
    }
    return { status: 'checkout_required', url: res.url };
  }

  /**
   * Raise or lower the units on an add-on's own subscription.
   *
   * `units` is an ABSOLUTE SET, not a delta — the schema's negative minimum is
   * a codegen artefact of a bare 32-bit int, not an invitation to send one.
   *
   * This one call serves both directions, so the direction is read from what
   * we last recorded rather than assumed. Raising charges the rest of the
   * period; lowering bills nothing now.
   *
   * ⚠ A decrease must NOT use `invoice` or `prorate`. At Polar those issue the
   * credit to the customer's POLAR BALANCE, and that balance is never returned
   * to the card automatically — a refund is the only route back. So a customer
   * who drops from 5 channels to 2 would be credited for a month they go on
   * using, and the money would sit in a balance nobody reconciles. This is the
   * same double-refund trap already documented for Lemon Squeezy.
   */
  async changeAddonQuantity(
    subscriptionId: number,
    itemType: ProviderItemType,
    quantity: number,
  ): Promise<void> {
    if (!(quantity >= 1)) {
      throw new BadRequestException(
        `A Polar add-on needs at least 1 unit; got ${quantity}. ` +
          'Use removeAddon to stop billing it.',
      );
    }

    const row = await this.requireRow(subscriptionId, itemType);
    const polarId = this.subscriptionIdOf(row, subscriptionId, 'change');

    // Unknown previous quantity is treated as a RAISE: billing for capacity
    // the customer now has is recoverable, silently not billing for it is not.
    const previous = row.providerQuantity;
    const isRaise = typeof previous === 'number' ? quantity > previous : true;

    if (typeof previous === 'number' && previous === quantity) {
      // Nothing to send. Polar would accept it and emit a
      // `subscription.updated` for a change that did not happen.
      return;
    }

    const res = await this.polar.patch<PolarSubscription>(
      `v1/subscriptions/${polarId}`,
      {
        units: quantity,
        proration_behavior: isRaise ? PRORATION_UP : PRORATION_DOWN,
      },
    );

    // RECORDED ONLY ON A RAISE, for exactly the reason `changePlan` above
    // records `providerPriceId` only on an upgrade: `PRORATION_DOWN` is
    // `next_period`, so Polar DEFERS a cut. The PATCH returns 200, the
    // subscription keeps billing the OLD units, and the new number appears as
    // `pending_update.units` with `applies_at` at the period end — verified
    // against the sandbox API and against `PendingSubscriptionUpdate` in the
    // 2026-10 schema.
    //
    // Writing the lowered number here made our row claim a quantity Polar was
    // not billing yet, and `polar-webhook.service.ts` names the consequence
    // in its own comment: `providerQuantity` is the ONLY thing this method
    // reads to decide whether the NEXT change is a raise or a cut, so a
    // prematurely lowered number makes the next raise bill as a cut — which
    // bills nothing and hands out the capacity for free.
    //
    // Nothing is lost by waiting. `handleSubscriptionLifecycle` writes
    // `providerQuantity` from the payload's own `units` on every non-terminal
    // event, so the renewal that actually applies the cut records it from the
    // provider's record rather than from our guess.
    //
    // The response is still trusted over our own argument on a raise: Polar
    // applies it immediately, and `units` on the 200 is that fact.
    if (isRaise) {
      await this.db
        .update(providerSubscriptions)
        .set({
          providerQuantity:
            typeof res?.units === 'number' ? res.units : quantity,
          updatedAt: new Date(),
        })
        .where(eq(providerSubscriptions.id, row.id));
    }
  }

  /**
   * An add-on IS a whole subscription here, so removing it cancels that
   * subscription rather than editing a line item.
   *
   * `cancel_at_period_end` rather than `revoke`: the month was bought and it
   * runs to the end, which is Stripe's behaviour and the industry default. It
   * is also reversible — the same field set to `false` un-cancels — so a
   * customer who changes their mind inside the period needs no new checkout
   * and no new card entry.
   *
   * The status is recorded as Polar reports it, NOT mapped to `canceled`. A
   * Polar cancellation at period end leaves the status `active`, and
   * overwriting it with a terminal word here would revoke an add-on the
   * customer has paid for and can still use.
   */
  async removeAddon(
    subscriptionId: number,
    itemType: ProviderItemType,
  ): Promise<void> {
    const row = await this.requireRow(subscriptionId, itemType);
    const polarId = this.subscriptionIdOf(
      row,
      subscriptionId,
      'stop billing for',
    );

    const res = await this.polar.patch<PolarSubscription>(
      `v1/subscriptions/${polarId}`,
      { cancel_at_period_end: true },
    );

    await this.db
      .update(providerSubscriptions)
      .set({
        providerStatus: res?.status ?? 'cancel_scheduled',
        endsAt: dateOf(res?.ends_at) ?? dateOf(res?.current_period_end),
        updatedAt: new Date(),
      })
      .where(eq(providerSubscriptions.id, row.id));
  }

  // ------------------------------------------------------------------ cancel

  /**
   * The dangerous one. Iterating `PROVIDER_ITEM_ORDER` — never `Promise.all`,
   * never the row order the database happened to return — is what puts
   * BASE_PLAN last. Each success is written before the next call is made, and
   * a failure propagates untouched so everything after it (including the base
   * plan) is left alive and correct in both systems.
   *
   * Unlike Lemon Squeezy, `atPeriodEnd` can actually be honoured here:
   * - at period end → `cancel_at_period_end: true`, access runs to the end of
   *   the paid period.
   * - immediately → `revoke: true`, access ends now.
   *
   * These are genuinely different operations at Polar, and conflating them is
   * the classic integration bug: a scheduled cancellation that revoked
   * immediately would cut off a customer who has paid for three more weeks.
   */
  async cancel(subscriptionId: number, atPeriodEnd: boolean): Promise<void> {
    const rows = await this.rowsFor(subscriptionId);
    const byType = new Map(rows.map((r) => [r.itemType, r]));

    for (const itemType of PROVIDER_ITEM_ORDER) {
      const row = byType.get(itemType);
      if (!row?.providerSubscriptionId) continue;

      const res = await this.polar.patch<PolarSubscription>(
        `v1/subscriptions/${row.providerSubscriptionId}`,
        atPeriodEnd ? { cancel_at_period_end: true } : { revoke: true },
      );

      // Immediately, one row at a time. Batching these to the end would leave
      // every row wrong the moment a later call throws.
      //
      // A SCHEDULED cancel keeps `is_default`: it is still billing until the
      // period ends, and the slot still belongs to Polar. An IMMEDIATE one
      // releases it, so the single slot the partial unique index allows is
      // free for whatever bills this account next — without that, the account
      // reads as paying while nothing bills it and a fresh signup raises 23505
      // after the money has been taken.
      await this.db
        .update(providerSubscriptions)
        .set({
          providerStatus:
            res?.status ?? (atPeriodEnd ? 'cancel_scheduled' : 'canceled'),
          ...(atPeriodEnd ? {} : { isDefault: false }),
          endsAt: dateOf(res?.ends_at) ?? (atPeriodEnd ? null : new Date()),
          renewsAt: atPeriodEnd ? dateOf(res?.current_period_end) : null,
          updatedAt: new Date(),
        })
        .where(eq(providerSubscriptions.id, row.id));
    }

    // Releasing the flag is half of it. `is_default` names the provider
    // billing THE ACCOUNT, not one row, so an account mid-cutover with a live
    // row at another provider must hand the flag over rather than be left with
    // none — zero defaults makes `hasLiveBasePlan` answer false for a paying
    // customer. Runs after the writes above, so a row just cancelled cannot
    // win its own heir search.
    if (!atPeriodEnd) {
      const base = byType.get('BASE_PLAN');
      await rehomeDefault({
        subscriptionId,
        excludeRowId: base?.id,
        db: this.db,
      });
    }
  }

  // ------------------------------------------------------------ pause/resume

  /**
   * Pause every subscription on the account, add-ons included — pausing only
   * the base plan would leave the add-ons billing a customer who is using
   * nothing.
   *
   * Period-end only. Polar has no "pause now": `pause_at_period_end` is the
   * only pause there is, which also means someone who pauses keeps what they
   * already paid for until it runs out. That is the behaviour the Paddle
   * adapter chose deliberately, so the two agree.
   */
  async pause(subscriptionId: number): Promise<void> {
    await this.eachRow(subscriptionId, (polarId) =>
      this.polar.patch<PolarSubscription>(`v1/subscriptions/${polarId}`, {
        pause_at_period_end: true,
      }),
    );
  }

  /**
   * Resume now.
   *
   * ⚠ This CHARGES. Polar: "Resume a paused subscription immediately, starting
   * a new billing period and charging the customer." So resuming is not a
   * free undo of a pause that has already taken effect — which is why it is
   * only ever reached from an explicit user action, never from a sweep.
   *
   * A pause that has merely been SCHEDULED is cancelled by
   * `pause_at_period_end: false` instead, and costs nothing. Both are tried in
   * that order per row, so resuming an account whose pause has not landed yet
   * does not bill it.
   */
  async resume(subscriptionId: number): Promise<void> {
    await this.eachRow(subscriptionId, async (polarId) => {
      const live = await this.polar.get<PolarSubscription>(
        `v1/subscriptions/${polarId}`,
      );

      // Still running with a pause pending: just cancel the pause. No money
      // moves, and the customer keeps the period they already paid for.
      if (live?.status !== 'paused' && live?.pause_at_period_end) {
        return this.polar.patch<PolarSubscription>(
          `v1/subscriptions/${polarId}`,
          { pause_at_period_end: false },
        );
      }

      return this.polar.patch<PolarSubscription>(
        `v1/subscriptions/${polarId}`,
        { resume: true },
      );
    });
  }

  // ----------------------------------------------- portal, invoices, profile

  /**
   * A customer-portal session.
   *
   * Minted per request and never cached: Polar's token expires after an hour,
   * and their own guidance is to "generate a fresh link at click time rather
   * than storing it". A cached URL is a dead link to a customer who opens
   * billing the next day.
   *
   * `update_payment_method` opens the portal's Billing page, where the cards
   * and billing details live, instead of the overview — from which a customer
   * who pressed "Update card" had to find that page themselves. There is no
   * deep link to the add-card modal itself; the page is as close as it goes.
   */
  async createPortalLink(
    subscriptionId: number,
    intent: PortalIntent,
    _opts?: { workspaceId?: string },
  ): Promise<{ url: string }> {
    const res = await this.customerSession(subscriptionId);

    // `customer_portal_url`, not `url` — the checkout response uses `url` and
    // reading the wrong one here returns undefined, which would surface as a
    // blank page rather than an error.
    const url = res?.customer_portal_url;
    if (!url) {
      this.logger.error(
        `Polar returned no portal url for subscription ${subscriptionId} (${intent}).`,
      );
      throw new BadGatewayException({
        statusCode: 502,
        error: 'Bad Gateway',
        code: 'PORTAL_UNAVAILABLE',
        message: 'The billing portal is not available right now.',
      });
    }
    return {
      url:
        intent === 'update_payment_method'
          ? polarPortalPage(url, 'settings')
          : url,
    };
  }

  /**
   * Polar orders, read as invoices. There is no separate invoice resource —
   * an order IS the billing record.
   *
   * An account is several Polar subscriptions, so its invoices are several
   * lists, merged newest first and cut to `limit` — the same shape as the
   * Lemon Squeezy adapter, for the same reason.
   *
   * `downloadUrl` is null rather than fetched. Polar generates invoice PDFs
   * ON DEMAND: `GET /v1/orders/{id}/invoice` 404s until a `POST` to the same
   * path has queued one, asynchronously (202 Accepted). Fetching N PDFs here
   * would be N round trips for a list view, each of which may not be ready —
   * so the portal owns the download.
   */
  async listInvoices(
    subscriptionId: number,
    limit: number,
  ): Promise<ProviderInvoice[]> {
    const rows = (await this.rowsFor(subscriptionId)).filter(
      (r) => r.providerSubscriptionId && r.provider === PROVIDER,
    );
    if (rows.length === 0) return [];

    const { planCode } = await this.accountOf(subscriptionId);
    const planName = await this.catalogue.planName(planCode);

    // Polar's `limit` maxes at 100, and its DEFAULT is 10 — omitting it
    // silently returns the first ten orders and looks complete.
    const perPage = Math.max(1, Math.min(limit, 100));

    const lists = await Promise.all(
      rows.map(async (row) => {
        const query = new URLSearchParams({
          subscription_id: String(row.providerSubscriptionId),
          limit: String(perPage),
        });
        const res = await this.polar.get<PolarListResponse<PolarOrder>>(
          `v1/orders/?${query.toString()}`,
        );
        const description =
          row.itemType === 'BASE_PLAN'
            ? `${planName} plan`
            : this.catalogue.addonName(row.itemType as ProviderItemType);

        return (res?.items ?? []).map((order) =>
          this.toInvoice(order, description),
        );
      }),
    );

    return lists
      .flat()
      .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
      .slice(0, limit);
  }

  /**
   * The card and billing contact on file.
   *
   * `card` is null: Polar's subscription and customer objects do not carry the
   * card brand or last four. Null rather than a guess — a wrong last4 on a
   * settings page reads as the wrong card being charged.
   */
  async getBillingProfile(subscriptionId: number): Promise<BillingProfile> {
    const base = await this.requireRow(subscriptionId, 'BASE_PLAN');
    const { userId } = await this.accountOf(subscriptionId);

    // By our own user id where possible: Polar exposes a parallel
    // `/customers/external/{external_id}` family precisely so a mapping table
    // is not needed, and it works even on a row written before
    // `provider_customer_id` was filled.
    const path = base.providerCustomerId
      ? `v1/customers/${base.providerCustomerId}`
      : `v1/customers/external/${encodeURIComponent(userId)}`;

    const customer = await this.polar.get<{
      email?: string | null;
      name?: string | null;
      billing_name?: string | null;
      billing_address?: PolarAddress | null;
      tax_id?: [string, string] | null;
    }>(path);

    return {
      card: null,
      billingDetails: {
        name: customer?.billing_name ?? customer?.name ?? null,
        email: customer?.email ?? null,
        country: customer?.billing_address?.country ?? null,
        address: toAddress(customer?.billing_address),
        // Polar answers `[value, format]`, e.g. ["FR61954506077", "eu_vat"];
        // the format is Polar's to infer, the value is what a person typed.
        taxId: customer?.tax_id?.[0] ?? null,
      },
    };
  }

  /**
   * Invoice name, address and tax ID, written AS THE CUSTOMER through
   * `PATCH /v1/customer-portal/customers/me` — the same call Polar's own portal
   * makes.
   *
   * Not the organization's `PATCH /v1/customers/{id}`: that one has no
   * `billing_name`, only `name`, and Polar prints `billing_name` on invoices
   * whenever it is set. A customer who once typed a company name in the portal
   * would see our edit "save" and their invoices carry on with the old name.
   *
   * The session is minted per call, like the portal link's; the token is never
   * logged or returned.
   */
  async updateBillingDetails(
    subscriptionId: number,
    details: BillingDetailsUpdate,
  ): Promise<void> {
    const session = await this.customerSession(subscriptionId);
    if (!session?.token) {
      throw new BadGatewayException({
        statusCode: 502,
        error: 'Bad Gateway',
        code: 'BILLING_DETAILS_UNAVAILABLE',
        message: 'Billing details cannot be saved right now.',
      });
    }

    const a = details.address;
    try {
      await this.polar.patchAsCustomer(
        'v1/customer-portal/customers/me',
        {
          billing_name: details.name,
          billing_address: {
            line1: a.line1,
            line2: a.line2,
            city: a.city,
            state: a.state,
            postal_code: a.postalCode,
            country: a.country,
          },
          tax_id: details.taxId,
        },
        session.token,
      );
    } catch (err) {
      if (!(err instanceof PolarValidationError)) throw err;
      const first = err.fields[0];
      throw new BillingDetailsRejectedError(
        fieldOf(first?.loc ?? []),
        first?.msg ?? err.message,
      );
    }
  }

  // ------------------------------------------------------------------ shared

  /** A customer session for the account's Polar customer. */
  private async customerSession(
    subscriptionId: number,
  ): Promise<PolarCustomerSession> {
    const base = await this.requireRow(subscriptionId, 'BASE_PLAN');
    const { userId } = await this.accountOf(subscriptionId);
    return this.polar.post<PolarCustomerSession>(
      'v1/customer-sessions/',
      base.providerCustomerId
        ? { customer_id: base.providerCustomerId }
        : { external_customer_id: userId },
    );
  }

  private toInvoice(order: PolarOrder, description: string): ProviderInvoice {
    return {
      id: order.id,
      date: order.created_at,
      description,
      // `total_amount` is after discounts AND taxes: what the customer
      // actually paid. Polar exposes seven amount fields, and both
      // `subtotal_amount` (before discounts) and `net_amount` (before tax)
      // would under-report a real charge on a billing page.
      amountCents: order.total_amount ?? 0,
      currency: (order.currency ?? 'USD').toUpperCase(),
      status: mapPolarOrderStatus(order.status),
      downloadUrl: null,
    };
  }

  /** Every provider row for one of our subscriptions. */
  /**
   * Stop billing every ADD-ON subscription of this account at Polar, leaving
   * the base plan alone.
   *
   * WHY THIS EXISTS, and why the webhook is the caller.
   *
   * At Polar an add-on IS its own subscription. `cancel()` above handles the
   * in-app path correctly — it iterates every row with BASE_PLAN last. But a
   * revocation that ORIGINATES AT POLAR (dunning after a card fails, which is
   * the common case, or an operator revoking in the dashboard) ends only the
   * subscription it happened to, and ours is the base plan. The add-ons go on
   * billing monthly, and `revokeBasePlan` has just marked our rows `expired`,
   * so the app no longer shows them: the customer is charged for capacity
   * they cannot see, with no in-app route to stop it.
   *
   * NEVER THROWS, and that is the whole contract. The caller is a webhook
   * handler running after Polar has already moved the money, and
   * `PolarClient` throws on ANY non-2xx — including the 404 an add-on that is
   * already gone returns. A throw here would turn a leaked add-on into a 500;
   * Polar retries that five times and disables the endpoint after ten
   * consecutive failures, which would take down billing for every customer on
   * the shared endpoint. So each row is attempted independently and failures
   * are logged LOUDLY for reconciliation to repair.
   *
   * `revoke: true` rather than `cancel_at_period_end`: the base plan has
   * already ended, so there is no period left to run out.
   */
  async cancelAddonsAtProvider(subscriptionId: number): Promise<void> {
    let rows: ProviderRow[];
    try {
      rows = await this.rowsFor(subscriptionId);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Could not read provider rows for subscription ${subscriptionId} ` +
          `while cancelling its Polar add-ons: ${message}. Any add-on is ` +
          'STILL BILLING at Polar.',
      );
      return;
    }

    for (const row of rows) {
      if (row.itemType === 'BASE_PLAN') continue;
      if (row.provider !== PROVIDER) continue;
      if (!row.providerSubscriptionId) continue;

      try {
        await this.polar.patch<PolarSubscription>(
          `v1/subscriptions/${row.providerSubscriptionId}`,
          { revoke: true },
        );
        this.logger.log(
          `Revoked Polar add-on ${row.itemType} ` +
            `(${row.providerSubscriptionId}) after the base plan ended for ` +
            `subscription ${subscriptionId}.`,
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `FAILED to revoke Polar add-on ${row.itemType} ` +
            `(${row.providerSubscriptionId}) for subscription ` +
            `${subscriptionId}: ${message}. It may STILL BE BILLING at ` +
            'Polar and needs manual cancellation.',
        );
      }
    }
  }

  private async rowsFor(subscriptionId: number): Promise<ProviderRow[]> {
    const rows = (await this.db
      .select()
      .from(providerSubscriptions)
      .where(
        eq(providerSubscriptions.subscriptionId, subscriptionId),
      )) as ProviderRow[];

    if (rows.length === 0) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no provider rows.`,
      );
    }
    return rows;
  }

  /**
   * Scoped to `provider === 'polar'` deliberately. `rowsFor` returns every
   * provider's rows, and during a migration window two rows can legitimately
   * share an `itemType` — picking by `itemType` alone risks handing a Stripe
   * or Lemon Squeezy id to a Polar call.
   */
  private async findRow(
    subscriptionId: number,
    itemType: ProviderItemType,
  ): Promise<ProviderRow | undefined> {
    const rows = await this.rowsFor(subscriptionId);
    return rows.find((r) => r.itemType === itemType && r.provider === PROVIDER);
  }

  /** Naming the item type matters: "not found" alone says nothing actionable. */
  private async requireRow(
    subscriptionId: number,
    itemType: ProviderItemType,
  ): Promise<ProviderRow> {
    const row = await this.findRow(subscriptionId, itemType);
    if (!row) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no ${PROVIDER} ${itemType} to change.`,
      );
    }
    return row;
  }

  private subscriptionIdOf(
    row: ProviderRow,
    subscriptionId: number,
    verb: string,
  ): string {
    if (!row.providerSubscriptionId) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no Polar subscription to ${verb}.`,
      );
    }
    return row.providerSubscriptionId;
  }

  /**
   * Run `fn` against every Polar subscription on the account, BASE_PLAN last,
   * recording each provider status before moving on.
   *
   * The ordering and the write-as-you-go are the same partial-failure
   * discipline `cancel` spells out; this shares it so pause and resume cannot
   * quietly acquire a different one.
   */
  private async eachRow(
    subscriptionId: number,
    fn: (polarId: string) => Promise<PolarSubscription>,
  ): Promise<void> {
    const rows = await this.rowsFor(subscriptionId);
    const byType = new Map(
      rows.filter((r) => r.provider === PROVIDER).map((r) => [r.itemType, r]),
    );

    for (const itemType of PROVIDER_ITEM_ORDER) {
      const row = byType.get(itemType);
      if (!row?.providerSubscriptionId) continue;

      const res = await fn(row.providerSubscriptionId);

      await this.db
        .update(providerSubscriptions)
        .set({
          providerStatus: res?.status ?? null,
          updatedAt: new Date(),
        })
        .where(eq(providerSubscriptions.id, row.id));
    }
  }

  private async accountOf(
    subscriptionId: number,
  ): Promise<{ userId: string; planCode: string }> {
    const rows = (await this.db
      .select({
        userId: subscriptions.userId,
        planCode: subscriptions.planCode,
      })
      .from(subscriptions)
      .where(eq(subscriptions.id, subscriptionId))) as {
      userId: string;
      planCode: string;
    }[];

    const row = rows[0];
    if (!row) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} does not exist.`,
      );
    }
    return row;
  }

  /** Polar needs an email on a checkout to bill anyone. */
  private async emailFor(userId: string): Promise<string> {
    const rows = (await this.db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId))) as { email: string }[];

    const email = rows[0]?.email;
    if (!email) {
      throw new BadRequestException(
        `User ${userId} has no email address; Polar needs one to bill.`,
      );
    }
    return email;
  }

  /**
   * Where Polar sends the customer once they have paid.
   *
   * The query string matches what `StripeAdapter` sends, so
   * `plans-shell.tsx` shows one success toast and polls until the plan flips,
   * whichever provider billed. `{CHECKOUT_ID}` is a literal template token
   * Polar substitutes — it is not an interpolation bug.
   */
  private successUrl(workspaceId: string, returnTo?: CheckoutReturn): string {
    const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:3001';
    // The signup flow's plan step. Not under `/w/:workspaceId`: the user has
    // not finished onboarding, and the app keeps them out of workspace routes
    // until they do. The step reads `?checkout=success` and waits for the
    // webhook to flip the plan before moving on.
    if (returnTo === 'onboarding') {
      return (
        `${frontendUrl}/onboarding/plan` +
        `?checkout=success&checkout_id={CHECKOUT_ID}`
      );
    }
    return (
      `${frontendUrl}/w/${workspaceId}/settings/plans` +
      `?checkout=success&checkout_id={CHECKOUT_ID}`
    );
  }
}

function dateOf(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Polar's address shape, as read and written. */
interface PolarAddress {
  line1?: string | null;
  line2?: string | null;
  postal_code?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
}

/** Ours, or null when Polar has none (an address without a country is none). */
function toAddress(a: PolarAddress | null | undefined): BillingAddress | null {
  if (!a?.country) return null;
  return {
    line1: a.line1 ?? null,
    line2: a.line2 ?? null,
    city: a.city ?? null,
    state: a.state ?? null,
    postalCode: a.postal_code ?? null,
    country: a.country,
  };
}

/**
 * Which of our fields a Polar 422 `loc` points at, e.g.
 * `["body", "billing_address", "postal_code"]` → `address`.
 */
function fieldOf(loc: string[]): BillingDetailsRejectedError['field'] {
  if (loc.includes('tax_id')) return 'taxId';
  if (loc.includes('billing_address')) return 'address';
  if (loc.includes('billing_name')) return 'name';
  return null;
}
