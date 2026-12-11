import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import type { DbType } from '../../drizzle/db';
import {
  invoiceLineItems,
  invoices,
  paymentMethods,
  providerSubscriptions,
  stripeCustomers,
  subscriptions,
  users,
  workspace,
  ProviderItemType,
} from '../../drizzle/schema';
import { AppLinks } from '../../email/links/app-links';
import { liveWorkspaces } from '../../posts/soft-delete/soft-delete';
import { CatalogueService } from './catalogue.service';
import { CustomerService } from '../services/customer.service';
import { StripeService } from '../../stripe/stripe.service';
import { assertProviderIsStripe } from '../../stripe/stripe-guard.util';
import type Stripe from 'stripe';
import {
  isLive,
  pickDefaultProvider,
} from '../services/provider-subscription.util';
import { asStripeChargeRefusal } from './stripe-payment-error.util';
import type { CheckoutReturn } from '../dto/billing.dto';
import { rehomeDefault } from '../services/rehome-default.util';
import {
  BillingProfile,
  PaymentProviderAdapter,
  PortalIntent,
  ProviderInvoice,
  PurchaseResult,
  PlanChangeDirection,
  PlanChangeOptions,
  type ProrationQuote,
  BillingDetailsRejectedError,
  type BillingDetailsUpdate,
} from './payment-provider.interface';
import {
  detailsOfStripeCustomer,
  rejectionOfStripeError,
  stripeTaxIdType,
} from './stripe-billing-details.util';

/** Per-request bound on the Stripe calls a settings page waits for (LS: LS_REQUEST_TIMEOUT_MS). */
export const STRIPE_REQUEST_TIMEOUT_MS = 10_000;

const PROVIDER = 'stripe' as const;

/** The subset of a `provider_subscriptions` row this adapter acts on. */
interface ProviderRow {
  id: number;
  itemType: string;
  providerSubscriptionId: string | null;
  providerItemId: string | null;
  provider: string;
  isDefault: boolean;
  /** The quantity Stripe is billing for this line, as we last wrote it. */
  providerQuantity?: number | null;
}

/**
 * Stripe, expressed as our billing intent.
 *
 * Unlike Lemon Squeezy, one Stripe subscription carries N items — the base
 * plan and every add-on live as line items on a SINGLE subscription. There is
 * no fan-out here: `cancel`, `pause`, and `resume` are each one call against
 * the subscription id shared by every row for this account, and an add-on
 * purchase either adds a new item or updates the quantity of an existing one,
 * completing server-side instead of redirecting to a hosted checkout.
 *
 * `getOrCreateStripeCustomer` is called ONLY from `createCheckout` here. That
 * used to run unconditionally at the top of `SubscriptionService.createSubscription`,
 * before the plan was even read — so a Lemon Squeezy signup would still create
 * a Stripe customer and write `stripe_customer_id`, silently. Moving it inside
 * this adapter means it only runs when Stripe was actually selected.
 */
@Injectable()
export class StripeAdapter implements PaymentProviderAdapter {
  readonly name = PROVIDER;

  constructor(
    @Inject(DRIZZLE) private db: DbType,
    private readonly stripe: StripeService,
    private readonly customers: CustomerService,
    private readonly catalogue: CatalogueService,
    private readonly links: AppLinks,
  ) {}

  // ---------------------------------------------------------------- checkout

  /**
   * The one exception to the Task 6 guard: no `provider_subscriptions` row
   * exists yet for a brand-new signup, so there is nothing to check against.
   */
  async createCheckout(
    userId: string,
    planCode: string,
    workspaceId: string,
    options: { returnTo?: CheckoutReturn } = {},
  ): Promise<{ url: string }> {
    const { stripeCustomerId } =
      await this.customers.getOrCreateStripeCustomer(userId);
    const priceId = await this.catalogue.resolveRef(
      PROVIDER,
      planCode,
      'BASE_PLAN',
    );

    const urls = this.returnUrls(workspaceId, options.returnTo);
    const session = await this.stripe.createCheckoutSession({
      customerId: stripeCustomerId,
      priceId,
      successUrl: urls.success,
      cancelUrl: urls.cancel,
      metadata: {
        workspaceId,
        userId,
        planCode,
      },
      // Only the exact string turns tax on: a typo leaves it off rather
      // than charging tax the business never registered to collect.
      automaticTax: process.env.STRIPE_AUTOMATIC_TAX === 'true',
    });

    if (!session.url) {
      throw new BadRequestException('Failed to create checkout session');
    }
    return { url: session.url };
  }

  /**
   * Where Stripe sends the customer after checkout. Same query strings as
   * `PolarAdapter.successUrl`, so the app handles both providers alike.
   *
   * `onboarding` is the signup flow's plan step. It is not under
   * `/w/:workspaceId`: the user has not finished onboarding, and the app keeps
   * them out of workspace routes until they do, dropping `?checkout=success`
   * on the way. `{CHECKOUT_SESSION_ID}` is a literal token Stripe fills in.
   */
  private returnUrls(
    workspaceId: string,
    returnTo?: CheckoutReturn,
  ): { success: string; cancel: string } {
    const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:3001';
    const base =
      returnTo === 'onboarding'
        ? `${frontendUrl}/onboarding/plan`
        : `${frontendUrl}/w/${workspaceId}/settings/plans`;
    return {
      success: `${base}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel: `${base}?checkout=cancelled`,
    };
  }

  // ------------------------------------------------------------------- plan

  /**
   * Move every line on the subscription to the new plan's prices, in ONE call.
   *
   * - `up`: `always_invoice` makes Stripe prorate the change to the second and
   *   invoice + collect the difference right now. Basic on the 1st and Max on
   *   the 15th charges half of (Max - Basic), not a month, and not nothing.
   *   `error_if_incomplete` makes it all-or-nothing: a declined card, or a bank
   *   that wants 3-D Secure, gets a 402 and Stripe does NOT apply the swap, so
   *   the customer is never left on a plan they have not paid for.
   * - `down`: `none`. The period was already invoiced at the old price and
   *   `plan-change.service.ts` keeps the customer on the old plan until it
   *   ends, so charging or crediting now would be wrong both ways.
   *
   * Add-ons move too: they are priced per plan, and leaving them behind bills
   * them at the old plan's price forever. All prices are resolved BEFORE the
   * Stripe call, so a missing add-on price cannot leave the base swapped alone.
   */
  async changePlan(
    subscriptionId: number,
    newPlanCode: string,
    direction: PlanChangeDirection,
    opts: PlanChangeOptions = {},
  ): Promise<void> {
    const { stripeSubscriptionId, lines, items, prices } =
      await this.planChangeItems(subscriptionId, newPlanCode);
    const billing: Pick<
      Stripe.SubscriptionUpdateParams,
      'proration_behavior' | 'payment_behavior' | 'proration_date'
    > =
      direction === 'up'
        ? {
            proration_behavior: 'always_invoice',
            payment_behavior: 'error_if_incomplete',
            // The moment the owner's quote was priced at, so the charge is
            // the figure they confirmed (see `quotePlanChange`).
            ...(opts.prorationDate
              ? { proration_date: opts.prorationDate }
              : {}),
          }
        : { proration_behavior: 'none' };

    try {
      await this.stripe.updateSubscription(stripeSubscriptionId, {
        items,
        ...billing,
        // Same call as the charge: `error_if_incomplete` refuses the whole
        // update, so a declined upgrade leaves the cancellation standing.
        ...(opts.endCancellation ? { cancel_at_period_end: false } : {}),
      });
    } catch (err) {
      throw asStripeChargeRefusal(err) ?? err;
    }

    for (const [i, row] of lines.entries()) {
      await this.db
        .update(providerSubscriptions)
        .set({ providerPriceId: prices[i], updatedAt: new Date() })
        .where(eq(providerSubscriptions.id, row.id));
    }
  }

  // ----------------------------------------------------------------- add-ons

  /**
   * Stripe can add a line item and invoice immediately, so this always
   * completes here — it never returns `checkout_required`, unlike Lemon
   * Squeezy where a brand-new add-on has to start at a hosted checkout.
   */
  async purchaseAddon(
    subscriptionId: number,
    itemType: ProviderItemType,
    quantity: number,
  ): Promise<PurchaseResult> {
    const rows = await this.rowsFor(subscriptionId);
    // `rowsFor` deliberately returns every provider's rows so the Task 6
    // guard can see a foreign default row. During the LS -> Stripe migration
    // window an account can hold BOTH a Lemon Squeezy and a Stripe row for
    // the same item type at once — this filter is what keeps that foreign
    // row's id from being handed to a Stripe API call.
    const existing = rows.find(
      (r) => r.itemType === itemType && r.provider === PROVIDER,
    );

    if (existing?.providerItemId) {
      await this.changeAddonQuantity(subscriptionId, itemType, quantity);
      return { status: 'completed', quantity };
    }

    const base = this.require(rows, 'BASE_PLAN', subscriptionId);
    if (!base.providerSubscriptionId) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no Stripe subscription to add an item to.`,
      );
    }

    const { planCode } = await this.accountOf(subscriptionId);
    const priceId = await this.catalogue.resolveRef(
      PROVIDER,
      planCode,
      itemType,
    );

    // Charged now and all-or-nothing (see `StripeService`): a refused card
    // throws here, before any row below is written, and Stripe added no line.
    let item: Stripe.SubscriptionItem;
    try {
      item = await this.stripe.addSubscriptionItem({
        subscriptionId: base.providerSubscriptionId,
        priceId,
        quantity,
      });
    } catch (err) {
      throw asStripeChargeRefusal(err) ?? err;
    }

    // `isDefault` is FALSE here, and that is not a detail.
    //
    // The flag marks the account's default PROVIDER, not its default item — a
    // property of the account, carried by exactly one row. `0032` enforces
    // that with a partial unique index (`... ON provider_subscriptions
    // (subscription_id) WHERE is_default`), so setting it on every add-on
    // insert meant an account that already had one — every Stripe account,
    // whose BASE_PLAN row carries it — hit a 23505 unique violation AFTER
    // `addSubscriptionItem` had already put the billable line on the
    // subscription: the customer was charged, the request 500'd, and no
    // bookkeeping row was written.
    //
    // It was also wrong when it did land. `pickDefaultProvider` returns the
    // provider of whichever row holds the flag, so the "scoped to the default
    // provider" invariant that `findItem` and `hasLiveBasePlan` rest on would
    // have depended on insert order.
    //
    // The BASE_PLAN row is what carries the flag, written by
    // `writeStripeBasePlanRow` (and backfilled by `0034`) — and `require()`
    // above has already proved it exists, since an add-on cannot be added to a
    // subscription we hold no base plan for.
    await this.db
      .insert(providerSubscriptions)
      .values({
        subscriptionId,
        provider: PROVIDER,
        itemType,
        providerSubscriptionId: base.providerSubscriptionId,
        providerItemId: item.id,
        providerPriceId: priceId,
        providerQuantity: quantity,
        isDefault: false,
      })
      .onConflictDoUpdate({
        target: [
          providerSubscriptions.subscriptionId,
          providerSubscriptions.provider,
          providerSubscriptions.itemType,
        ],
        set: {
          providerItemId: item.id,
          providerPriceId: priceId,
          providerQuantity: quantity,
          updatedAt: new Date(),
        },
      });

    return { status: 'completed', quantity };
  }

  async changeAddonQuantity(
    subscriptionId: number,
    itemType: ProviderItemType,
    quantity: number,
  ): Promise<void> {
    const rows = await this.rowsFor(subscriptionId);
    const row = this.require(rows, itemType, subscriptionId);

    if (!row.providerItemId) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no Stripe ${itemType} line item to change.`,
      );
    }

    // More is charged now; less bills nothing until renewal. An unknown
    // previous quantity counts as more: Stripe prorates from what it really
    // bills, so `up` cannot overcharge, while `down` could hand out capacity
    // without collecting for it.
    const direction =
      quantity > (row.providerQuantity ?? 0) ? 'up' : ('down' as const);
    try {
      await this.stripe.updateSubscriptionItem(
        row.providerItemId,
        quantity,
        direction,
      );
    } catch (err) {
      throw asStripeChargeRefusal(err) ?? err;
    }

    await this.db
      .update(providerSubscriptions)
      .set({ providerQuantity: quantity, updatedAt: new Date() })
      .where(eq(providerSubscriptions.id, row.id));
  }

  /**
   * An add-on IS a line item here, so removing it deletes the subscription
   * ITEM rather than cancelling a whole subscription.
   */
  async removeAddon(
    subscriptionId: number,
    itemType: ProviderItemType,
  ): Promise<void> {
    const rows = await this.rowsFor(subscriptionId);
    const row = this.require(rows, itemType, subscriptionId);

    if (!row.providerItemId) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no Stripe ${itemType} line item to remove.`,
      );
    }

    await this.stripe.deleteSubscriptionItem(row.providerItemId);

    // `canceled`, NOT `removed`. `isLive` is a DENY-LIST — it fails open by
    // design, so a status it does not recognise reads as STILL BILLING.
    // `removed` was such a status, which meant a deleted Stripe line item went
    // on reading as live: it fed `billedQuantities` and, worse, it was
    // eligible to inherit `is_default` in `rehomeDefault`'s heir search, so a
    // removed add-on could become the row that makes an unbilled account read
    // as paying. This is the liveness-write-that-never-touches-the-flag shape
    // that broke the invariant twice before on this branch.
    //
    // Chose the existing vocabulary over widening the deny-list at the source:
    // `endStripeProviderRows` already writes `canceled` for the same meaning
    // ("this is over at the provider"), one spelling per fact is what stops
    // the next status from drifting out of the deny-list the same way, and it
    // needs no new entry to be correct. `removed` is ALSO added to
    // `STRIPE_TERMINAL_STATUSES` so rows already written that way — this code
    // has shipped nowhere yet, but a local or staging database may hold them —
    // read correctly rather than staying live forever.
    await this.db
      .update(providerSubscriptions)
      .set({
        providerStatus: 'canceled',
        updatedAt: new Date(),
      })
      .where(eq(providerSubscriptions.id, row.id));
  }

  // ------------------------------------------------------------------ cancel

  /**
   * One subscription, one call — no fan-out. Every row for this account
   * shares the same `providerSubscriptionId`, so cancelling the base plan's
   * is enough.
   */
  async cancel(subscriptionId: number, atPeriodEnd: boolean): Promise<void> {
    const rows = await this.rowsFor(subscriptionId);
    const base = this.require(rows, 'BASE_PLAN', subscriptionId);
    if (!base.providerSubscriptionId) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no Stripe subscription to cancel.`,
      );
    }

    await this.stripe.cancelSubscription(
      base.providerSubscriptionId,
      atPeriodEnd,
    );

    // An immediate cancel (atPeriodEnd=false) is genuine termination — the
    // same shape endStripeProviderRows exists for. It must drop is_default,
    // not just keep it the way expireStripeProviderRows does for stale-id
    // recovery: this account isn't expected to re-subscribe through Stripe
    // immediately, so the flag must free the single slot
    // provider_subscriptions_one_default_idx allows, or a later Lemon Squeezy
    // signup raises 23505 after LS has already taken the payment. The
    // subscription.deleted webhook (endStripeProviderRows) self-heals this
    // shortly after, so the gap this closes is only the window before that
    // webhook lands.
    //
    // A scheduled cancel (atPeriodEnd=true) is still billing until the period
    // ends, so it must keep is_default exactly like `cancel_scheduled` already
    // implies.
    await this.db
      .update(providerSubscriptions)
      .set({
        providerStatus: atPeriodEnd ? 'cancel_scheduled' : 'canceled',
        ...(atPeriodEnd ? {} : { isDefault: false }),
        updatedAt: new Date(),
      })
      .where(eq(providerSubscriptions.id, base.id));

    // Releasing the flag is only half of it. `is_default` names the provider
    // billing THE ACCOUNT, not this row, and mid-cutover a live Lemon Squeezy
    // row can survive an immediate Stripe cancel untouched — this UPDATE
    // touches one Stripe row. Leaving zero defaults on an account Lemon
    // Squeezy is still charging makes `hasLiveBasePlan` answer false for a
    // paying customer and opens a SECOND subscription through the FREE->paid
    // branch. Runs AFTER the write above so the row just cancelled is already
    // not-live and cannot win its own heir search.
    if (!atPeriodEnd) {
      await rehomeDefault({
        subscriptionId,
        excludeRowId: base.id,
        // The INJECTED handle, not the module-level one — see the helper's
        // doc comment. They are the same instance at runtime and different
        // fakes under test.
        db: this.db,
      });
    }
  }

  // ------------------------------------------------------------ pause/resume

  async pause(subscriptionId: number): Promise<void> {
    const rows = await this.rowsFor(subscriptionId);
    const base = this.require(rows, 'BASE_PLAN', subscriptionId);
    if (!base.providerSubscriptionId) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no Stripe subscription to pause.`,
      );
    }

    await this.stripe.pauseSubscription(base.providerSubscriptionId);

    await this.db
      .update(providerSubscriptions)
      .set({ providerStatus: 'paused', updatedAt: new Date() })
      .where(eq(providerSubscriptions.id, base.id));
  }

  async resume(subscriptionId: number): Promise<void> {
    const rows = await this.rowsFor(subscriptionId);
    const base = this.require(rows, 'BASE_PLAN', subscriptionId);
    if (!base.providerSubscriptionId) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no Stripe subscription to resume.`,
      );
    }

    await this.stripe.resumeSubscription(base.providerSubscriptionId);

    await this.db
      .update(providerSubscriptions)
      .set({ providerStatus: 'active', updatedAt: new Date() })
      .where(eq(providerSubscriptions.id, base.id));
  }

  // ------------------------------------------------- portal, invoices, profile

  /**
   * A one-shot Stripe billing-portal session. The customer comes back to the
   * billing settings of the workspace the caller names (`opts.workspaceId`, the
   * route's guard-validated one), else the one they were last in, so the portal
   * never strands them on a Stripe page.
   * `update_payment_method` opens the card form directly (`flow_data`), skipping
   * the portal's home screen.
   */
  async createPortalLink(
    subscriptionId: number,
    intent: PortalIntent,
    opts?: { workspaceId?: string },
  ): Promise<{ url: string }> {
    await this.rowsFor(subscriptionId);
    const { userId } = await this.accountOf(subscriptionId);
    const customer = await this.customerOf(userId);
    if (!customer) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no Stripe customer to open a portal for.`,
      );
    }

    const session = await this.stripe.getClient().billingPortal.sessions.create(
      {
        customer,
        return_url: opts?.workspaceId
          ? this.links.billing(opts.workspaceId)
          : await this.billingReturnUrl(userId),
        ...(intent === 'update_payment_method'
          ? { flow_data: { type: 'payment_method_update' as const } }
          : {}),
      },
      // Stripe's own default is 80 s; a settings page must not hang that
      // long. The same bound as Lemon Squeezy's client.
      { timeout: STRIPE_REQUEST_TIMEOUT_MS },
    );
    return { url: session.url };
  }

  /**
   * Read from the `invoices` mirror the webhooks keep, so listing costs no
   * Stripe call. The mirror stores no refund state and no line description of
   * its own: a refund still reads `paid`, and the description is the largest
   * line item's (the first of equals), else the account's plan name. Largest,
   * not first: an upgrade's invoice opens with the CREDIT for unused time on
   * the old plan, which named a $17 charge "Unused time on Basic".
   */
  async listInvoices(
    subscriptionId: number,
    limit: number,
  ): Promise<ProviderInvoice[]> {
    await this.rowsFor(subscriptionId);

    const rows = await this.db
      .select()
      .from(invoices)
      .where(eq(invoices.subscriptionId, subscriptionId))
      .orderBy(desc(invoices.createdAt), desc(invoices.id))
      .limit(limit);
    if (rows.length === 0) return [];

    const lines = await this.db
      .select({
        invoiceId: invoiceLineItems.invoiceId,
        description: invoiceLineItems.description,
        totalCents: invoiceLineItems.totalCents,
      })
      .from(invoiceLineItems)
      .where(
        inArray(
          invoiceLineItems.invoiceId,
          rows.map((r) => r.id),
        ),
      )
      .orderBy(asc(invoiceLineItems.id));
    const mainLine = new Map<number, { description: string; cents: number }>();
    for (const line of lines) {
      const best = mainLine.get(line.invoiceId);
      if (!best || line.totalCents > best.cents)
        mainLine.set(line.invoiceId, {
          description: line.description,
          cents: line.totalCents,
        });
    }

    const { planCode } = await this.accountOf(subscriptionId);
    const fallback = `${await this.catalogue.planName(planCode)} plan`;

    return rows.map((r) => ({
      id: r.stripeInvoiceId,
      date: (r.paidAt ?? r.createdAt).toISOString(),
      description: mainLine.get(r.id)?.description ?? fallback,
      amountCents: r.totalCents,
      currency: r.currency.toUpperCase(),
      status: this.invoiceStatus(r.status),
      downloadUrl: r.invoicePdfUrl ?? r.hostedInvoiceUrl ?? null,
    }));
  }

  /**
   * The default card from the `payment_methods` mirror (else the newest one),
   * and the invoice name, address and tax ID from the Stripe customer, which
   * is not mirrored: one Stripe call, which the overview caches and bounds.
   */
  async getBillingProfile(subscriptionId: number): Promise<BillingProfile> {
    await this.rowsFor(subscriptionId);
    const { userId } = await this.accountOf(subscriptionId);
    const customer = await this.customerOf(userId);
    if (!customer) return { card: null, billingDetails: null };

    const [methods, stripeCustomer] = await Promise.all([
      this.db
        .select()
        .from(paymentMethods)
        .where(eq(paymentMethods.stripeCustomerId, customer))
        .orderBy(
          desc(paymentMethods.isDefault),
          desc(paymentMethods.createdAt),
        ),
      this.stripe
        .getClient()
        .customers.retrieve(
          customer,
          { expand: ['tax_ids'] },
          { timeout: STRIPE_REQUEST_TIMEOUT_MS },
        ),
    ]);

    const method = methods[0];
    return {
      card: method
        ? { brand: method.cardBrand ?? null, last4: method.cardLast4 ?? null }
        : null,
      billingDetails: stripeCustomer.deleted
        ? null
        : detailsOfStripeCustomer(stripeCustomer),
    };
  }

  /**
   * Invoice name, address and tax ID, saved on the Stripe customer so they
   * are edited in our settings page rather than Stripe's portal.
   *
   * The tax ID needs a Stripe `type`, taken from the billing country; a
   * country with none in our table is refused before anything is saved. A
   * changed tax ID is ADDED before the old one is deleted, so a value Stripe
   * refuses never costs the customer the one they had.
   */
  async updateBillingDetails(
    subscriptionId: number,
    details: BillingDetailsUpdate,
  ): Promise<void> {
    await this.rowsFor(subscriptionId);
    const { userId } = await this.accountOf(subscriptionId);
    const customer = await this.customerOf(userId);
    if (!customer) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no Stripe customer to save billing details on.`,
      );
    }

    const taxIdType = details.taxId
      ? stripeTaxIdType(details.address.country)
      : null;
    if (details.taxId && !taxIdType) {
      throw new BillingDetailsRejectedError(
        'taxId',
        'A tax ID from this country can’t be added here. Leave it empty, or contact support to add it.',
      );
    }

    const customers = this.stripe.getClient().customers;
    const opts = { timeout: STRIPE_REQUEST_TIMEOUT_MS };
    const a = details.address;
    try {
      await customers.update(
        customer,
        {
          name: details.name,
          // Stripe clears an address field with '' (null is not accepted).
          address: {
            line1: a.line1 ?? '',
            line2: a.line2 ?? '',
            city: a.city ?? '',
            state: a.state ?? '',
            postal_code: a.postalCode ?? '',
            country: a.country,
          },
        },
        opts,
      );

      const existing = await customers.listTaxIds(
        customer,
        { limit: 100 },
        opts,
      );
      const keep =
        details.taxId && taxIdType
          ? existing.data.find(
              (t) => t.type === taxIdType && t.value === details.taxId,
            )
          : undefined;
      if (details.taxId && taxIdType && !keep) {
        await customers.createTaxId(
          customer,
          { type: taxIdType, value: details.taxId },
          opts,
        );
      }
      for (const old of existing.data) {
        if (old.id !== keep?.id) {
          await customers.deleteTaxId(customer, old.id, undefined, opts);
        }
      }
    } catch (err) {
      throw rejectionOfStripeError(err) ?? err;
    }
  }

  /** `uncollectible` is Stripe giving up on a charge: that is a failed one. */
  private invoiceStatus(status: string): ProviderInvoice['status'] {
    switch (status) {
      case 'paid':
        return 'paid';
      case 'void':
        return 'void';
      case 'uncollectible':
        return 'failed';
      default:
        return 'pending';
    }
  }

  private async customerOf(userId: string): Promise<string | null> {
    const rows = await this.db
      .select({ id: stripeCustomers.stripeCustomerId })
      .from(stripeCustomers)
      .where(eq(stripeCustomers.userId, userId))
      .limit(1);
    return rows[0]?.id ?? null;
  }

  /**
   * Billing settings of the workspace the person last opened, else the first
   * they own, else the app root. A subscription belongs to the account, not to
   * a workspace, so there is no single "right" one.
   */
  private async billingReturnUrl(userId: string): Promise<string> {
    const [last] = await this.db
      .select({ id: workspace.id })
      .from(users)
      // Never return the customer to a soft-deleted workspace's page.
      .innerJoin(
        workspace,
        and(eq(workspace.id, users.lastAccessedWorkspaceId), liveWorkspaces()),
      )
      .where(eq(users.id, userId))
      .limit(1);
    if (last) return this.links.billing(last.id);

    const [owned] = await this.db
      .select({ id: workspace.id })
      .from(workspace)
      .where(and(eq(workspace.ownerId, userId), liveWorkspaces()))
      .orderBy(asc(workspace.createdAt), asc(workspace.id))
      .limit(1);
    return owned ? this.links.billing(owned.id) : this.links.frontend('/');
  }

  /**
   * What an upgrade to `newPlanCode` invoices right now, priced by Stripe.
   *
   * A preview of the exact update `changePlan` sends: the same items and
   * prices, the same `always_invoice`. A preview is the whole next invoice,
   * so only the proration lines are kept: those are what `always_invoice`
   * bills at once; the rest is the renewal. Nothing changes at Stripe.
   *
   * The subscription is read alongside for its billing mode, which decides
   * which price Stripe credited the unused time at (see `creditBasis`).
   */
  async quotePlanChange(
    subscriptionId: number,
    newPlanCode: string,
  ): Promise<ProrationQuote> {
    const { stripeSubscriptionId, lines, items } = await this.planChangeItems(
      subscriptionId,
      newPlanCode,
    );
    // Stripe prorates to the second: one fixed moment, handed back so the
    // upgrade itself is prorated at it and charges exactly this figure.
    const prorationDate = Math.floor(Date.now() / 1000);
    const client = this.stripe.getClient();
    const [preview, subscription] = await Promise.all([
      client.invoices.createPreview(
        {
          subscription: stripeSubscriptionId,
          subscription_details: {
            items,
            proration_behavior: 'always_invoice',
            proration_date: prorationDate,
          },
        },
        { timeout: STRIPE_REQUEST_TIMEOUT_MS },
      ),
      client.subscriptions.retrieve(
        stripeSubscriptionId,
        {},
        { timeout: STRIPE_REQUEST_TIMEOUT_MS },
      ),
    ]);
    if (preview.lines.has_more) {
      throw new Error(
        `Stripe's preview for subscription ${subscriptionId} has more lines than one page; not quoting from part of it.`,
      );
    }
    // With Stripe Tax on, the upgrade invoice is taxed too. A tax Stripe could
    // not compute (no address, a system error) leaves only the pre-tax sum,
    // which would understate the charge.
    if (
      preview.automatic_tax?.enabled &&
      preview.automatic_tax.status !== 'complete'
    ) {
      throw new Error(
        `Stripe could not compute the tax on subscription ${subscriptionId}'s upgrade (${preview.automatic_tax.status ?? 'no status'}); not quoting a pre-tax figure.`,
      );
    }

    const typeOf = new Map(
      lines.map((r) => [r.providerItemId, r.itemType as ProviderItemType]),
    );
    // `classic` credits unused time at the price the item holds now;
    // `flexible` at the amount it was last billed.
    const mode = subscription.billing_mode?.type;
    const creditBasis =
      mode === 'flexible'
        ? 'last_billed'
        : mode === 'classic'
          ? 'current_price'
          : null;
    return {
      currency: preview.currency,
      creditBasis,
      prorationDate,
      lines: preview.lines.data
        .filter((l) => l.parent?.subscription_item_details?.proration)
        .map((l) => ({
          itemType:
            typeOf.get(
              l.parent?.subscription_item_details?.subscription_item ?? null,
            ) ?? null,
          // `amount` is before exclusive tax and already holds inclusive tax.
          amountCents:
            l.amount +
            (l.taxes ?? [])
              .filter((t) => t.tax_behavior === 'exclusive')
              .reduce((sum, t) => sum + t.amount, 0),
        })),
    };
  }

  /**
   * The items a plan change moves, and the new plan's price for each: the
   * base and every live add-on (add-ons are priced per plan, and leaving them
   * behind bills them at the old plan's price forever). Every price is
   * resolved BEFORE any Stripe call, so a missing add-on price cannot leave
   * the base swapped alone.
   *
   * `items` is subscription-level (`[{ id, price }]`) because Stripe's item
   * update endpoint takes no `price`, only `quantity`.
   */
  private async planChangeItems(subscriptionId: number, newPlanCode: string) {
    const rows = await this.rowsFor(subscriptionId);
    const base = this.require(rows, 'BASE_PLAN', subscriptionId);

    if (!base.providerItemId || !base.providerSubscriptionId) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no Stripe line item for its base plan.`,
      );
    }

    const addons = rows.filter(
      (r) =>
        r.provider === PROVIDER &&
        r.itemType !== 'BASE_PLAN' &&
        !!r.providerItemId &&
        isLive(r as never),
    );
    const lines = [base, ...addons];
    const prices = await Promise.all(
      lines.map((r) =>
        this.catalogue.resolveRef(
          PROVIDER,
          newPlanCode,
          r.itemType as ProviderItemType,
        ),
      ),
    );
    const items = lines.map((r, i) => ({
      id: r.providerItemId as string,
      price: prices[i],
    }));
    const stripeSubscriptionId: string = base.providerSubscriptionId;
    return { base, stripeSubscriptionId, lines, items, prices };
  }

  // ------------------------------------------------------------------ shared

  /**
   * Every Stripe row for one of our subscriptions. Refuses before touching
   * Stripe, not after — without this the Task 6 guard is defined, tested, and
   * never called: dead code protecting nothing.
   */
  private async rowsFor(subscriptionId: number): Promise<ProviderRow[]> {
    const rows = await this.db
      .select()
      .from(providerSubscriptions)
      .where(eq(providerSubscriptions.subscriptionId, subscriptionId));

    const typed = rows as ProviderRow[];
    assertProviderIsStripe(pickDefaultProvider(typed as never), subscriptionId);
    return typed;
  }

  /**
   * Naming the item type matters: "not found" alone says nothing actionable.
   *
   * Scoped to `provider === 'stripe'` deliberately — `rows` here is
   * `rowsFor`'s full, unfiltered result (every provider, so the Task 6 guard
   * can inspect the default row). During the LS -> Stripe migration window
   * two rows can legitimately share an `itemType`, and picking one by
   * `itemType` alone risks handing a Lemon Squeezy id to a Stripe call. This
   * mirrors `findItem` in `provider-subscription.util.ts`, which scopes to
   * the default provider for exactly this reason.
   */
  private require(
    rows: ProviderRow[],
    itemType: ProviderItemType,
    subscriptionId: number,
  ): ProviderRow {
    const row = rows.find(
      (r) => r.itemType === itemType && r.provider === PROVIDER,
    );
    if (!row) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} has no ${PROVIDER} ${itemType} to change.`,
      );
    }
    return row;
  }

  private async accountOf(
    subscriptionId: number,
  ): Promise<{ userId: string; planCode: string }> {
    const rows = await this.db
      .select({
        userId: subscriptions.userId,
        planCode: subscriptions.planCode,
      })
      .from(subscriptions)
      .where(eq(subscriptions.id, subscriptionId));

    const row = (rows as { userId: string; planCode: string }[])[0];
    if (!row) {
      throw new BadRequestException(
        `Subscription ${subscriptionId} does not exist.`,
      );
    }
    return row;
  }
}
