import { PaymentProvider, ProviderItemType } from '../../drizzle/schema';
import type { CheckoutReturn } from '../dto/billing.dto';

/**
 * Buying an add-on does not mean the same thing at every provider.
 *
 * Stripe adds an item to the existing subscription and invoices immediately,
 * so the purchase is finished when the call returns. Lemon Squeezy has no
 * endpoint that creates a subscription — `POST /v1/subscription-items` does
 * not exist — so a NEW add-on can only start at a hosted checkout, and
 * finishes later via webhook.
 *
 * A discriminated union rather than a nullable url: callers must branch, so
 * the redirect case cannot be forgotten.
 */
export type PurchaseResult =
  | { status: 'completed'; quantity: number }
  | { status: 'checkout_required'; url: string };

/**
 * Which way a plan change moves, which decides whether the remaining part of
 * the period is billed now (`up`) or not at all (`down`).
 *
 * Named by DIRECTION rather than by proration mode, because each provider
 * spells the mechanism differently — Paddle has `proration_billing_mode`,
 * Lemon Squeezy has `invoice_immediately`, Stripe has proration behaviours —
 * and the interface is meant to carry intent, not one provider's vocabulary.
 */
export type PlanChangeDirection = 'up' | 'down';

export interface PlanChangeOptions {
  endCancellation?: boolean;
  /**
   * Unix seconds: prorate an `up` change as though made at this moment, the
   * one its quote was priced at (`ProrationQuote.prorationDate`), so the charge
   * equals the quote. Validated by the caller; ignored for `down`.
   */
  prorationDate?: number;
}

/**
 * One prorated line of an upgrade, as the provider would invoice it now: a
 * negative amount is the credit for the unused time on the old price, a
 * positive one the charge for the rest of the period on the new price.
 * `amountCents` includes any tax the provider adds on top of the line, so the
 * sum is what is collected. `itemType` is null for a line the provider names
 * no item of ours for.
 */
export interface ProrationQuoteLine {
  itemType: ProviderItemType | null;
  amountCents: number;
}

/**
 * Which price a credit line was priced at. `current_price`: the price the item
 * holds now (Stripe's `classic` billing mode). `last_billed`: the amount the
 * item was last invoiced at (Stripe's `flexible` mode, the default for every
 * subscription created on API 2025-09-30.clover or later). The two differ only
 * after a price swap that billed nothing, such as a scheduled downgrade.
 */
export type ProrationCreditBasis = 'current_price' | 'last_billed';

export interface ProrationQuote {
  currency: string;
  /** Null when the provider did not say; a caller that depends on it has no figure. */
  creditBasis: ProrationCreditBasis | null;
  /** Unix seconds the proration was priced at; charge with the same one. */
  prorationDate: number;
  lines: ProrationQuoteLine[];
}

/**
 * What the hosted billing portal should open on. `update_payment_method` goes
 * straight to the card form where the provider supports it; `portal` is the
 * provider's general customer page.
 */
export type PortalIntent = 'portal' | 'update_payment_method';

/**
 * One invoice, in our vocabulary rather than the provider's. `void` is part of
 * the union on purpose: both providers can void an invoice and the settings
 * screen shows it distinctly from a failed one.
 */
export interface ProviderInvoice {
  id: string;
  /** ISO 8601. */
  date: string;
  description: string;
  amountCents: number;
  currency: string;
  status: 'paid' | 'pending' | 'failed' | 'refunded' | 'void';
  downloadUrl: string | null;
}

/**
 * The card and billing contact on file. `billingDetails` is null where the
 * provider does not hand them over.
 */
export interface BillingProfile {
  card: { brand: string | null; last4: string | null } | null;
  billingDetails: {
    name: string | null;
    email: string | null;
    country: string | null;
    /**
     * The full address and tax ID, where the provider hands them over. Only
     * an adapter that can also WRITE them (`updateBillingDetails`) fills
     * these; the others leave them out, and the overview reads that as null.
     */
    address?: BillingAddress | null;
    taxId?: string | null;
  } | null;
}

/** A postal address as the invoice prints it. `country` is ISO 3166-1 alpha-2. */
export interface BillingAddress {
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  country: string;
}

/** What the settings page's "Billing details" dialog saves. */
export interface BillingDetailsUpdate {
  /** The name printed on invoices, e.g. a company name. */
  name: string;
  address: BillingAddress;
  /** VAT/GST/EIN number; null clears it. */
  taxId: string | null;
}

/**
 * The provider refused the details: a field it validates (a tax ID that does
 * not match the country, say). `field` names which, when the provider said;
 * the service turns this into a 422 the dialog can pin to that field.
 */
export class BillingDetailsRejectedError extends Error {
  constructor(
    readonly field: 'name' | 'address' | 'taxId' | null,
    readonly detail: string,
  ) {
    super(`Billing details rejected${field ? ` (${field})` : ''}: ${detail}`);
    this.name = 'BillingDetailsRejectedError';
  }
}

export function isCheckoutRequired(
  result: PurchaseResult,
): result is { status: 'checkout_required'; url: string } {
  return result.status === 'checkout_required';
}

/**
 * The order to act on a subscription's parts when an operation must touch all
 * of them (cancel, or a provider migration).
 *
 * BASE_PLAN is LAST on purpose. A Lemon Squeezy cancel is N API calls, and if
 * the sequence breaks midway the customer must still hold the plan that runs
 * their service. Cancelling the base plan first and failing afterwards would
 * end their access while the add-ons carried on billing — the worst reachable
 * state.
 */
export const PROVIDER_ITEM_ORDER: ProviderItemType[] = [
  'EXTRA_CHANNEL',
  'EXTRA_MEMBER',
  'EXTRA_WORKSPACE',
  'EXTRA_AI_TOKENS',
  'BASE_PLAN',
];

/**
 * One account's payment provider, expressed as INTENT.
 *
 * Deliberately no method takes or returns a provider id. Callers pass our own
 * `subscriptionId` plus an `itemType`; the adapter looks up its own
 * `provider_subscriptions` rows. A leaked `subscriptionItemId` would make the
 * Lemon Squeezy adapter unwritable — it has no single item to name, because
 * each add-on is a separate subscription there.
 */
export interface PaymentProviderAdapter {
  readonly name: PaymentProvider;

  /**
   * Hosted checkout for a new paid subscription.
   *
   * `options.returnTo` picks the page the customer lands on after paying:
   * the workspace's plans page (default) or the signup flow's plan step.
   * Polar and Stripe honour it. Lemon Squeezy and Paddle ignore it and return
   * to the plans page, from which the app's onboarding guard routes an
   * un-onboarded user back into onboarding.
   */
  createCheckout(
    userId: string,
    planCode: string,
    workspaceId: string,
    options?: { returnTo?: CheckoutReturn },
  ): Promise<{ url: string }>;

  /**
   * Move the account to another paid plan.
   *
   * `direction` exists because the money moves differently each way and only
   * the caller knows which way it is going:
   *
   * - `up`: the part of the period still to run is charged NOW, so an upgrade
   *   on the 15th of a monthly cycle collects about half the difference. This
   *   is the industry norm and what the plan UI promises.
   * - `down`: nothing is billed now. The current period was already invoiced
   *   at the OLD price, and `plan-change.service.ts` keeps the customer on
   *   that plan until `currentPeriodEnd` — so charging or crediting here would
   *   refund half a month the customer then goes on using.
   *
   * It is a required argument rather than something each adapter infers:
   * inferring it means reading the old and new prices and comparing them,
   * which is a second source of truth about which direction a change is, next
   * to the `PLAN_HIERARCHY` the service already decided it with.
   *
   * `opts.endCancellation`: the account had cancelled at period end and is now
   * choosing a plan, i.e. choosing to stay. The cancellation ends in the SAME
   * provider call as the plan change, so a refused upgrade charge leaves it
   * cancelled exactly as before. Only Stripe honours it today; the adapters
   * being retired ignore it.
   */
  changePlan(
    subscriptionId: number,
    newPlanCode: string,
    direction: PlanChangeDirection,
    opts?: PlanChangeOptions,
  ): Promise<void>;

  /**
   * The prorated lines an UPGRADE to `newPlanCode` would invoice right now,
   * priced by the provider itself, so the owner sees the amount the upgrade
   * then collects. Nothing changes at the provider. Optional: only Stripe
   * can preview a proration, and a caller without it shows no figure.
   */
  quotePlanChange?(
    subscriptionId: number,
    newPlanCode: string,
  ): Promise<ProrationQuote>;

  purchaseAddon(
    subscriptionId: number,
    itemType: ProviderItemType,
    quantity: number,
  ): Promise<PurchaseResult>;

  changeAddonQuantity(
    subscriptionId: number,
    itemType: ProviderItemType,
    quantity: number,
  ): Promise<void>;

  /**
   * Whether a DECREASE (a lower quantity, or a removal) takes effect only at
   * the period end rather than now.
   *
   * Absent/false means the provider applies the smaller quantity immediately
   * and simply does not bill for the difference — Paddle's `do_not_bill`,
   * Stripe's default. There the customer bought the month, the month is not
   * refunded, and taking the capacity away at once is the industry default.
   *
   * TRUE means the provider goes on billing the OLD quantity until the period
   * ends — Polar's `next_period`, which parks the new number in
   * `pending_update.units` and applies it at `applies_at`. There, taking the
   * capacity away when the customer asks charges them for capacity they no
   * longer have. `addon.service.removeAddon` reads this to leave the
   * entitlement alone and let the renewal webhook apply the cut, which is the
   * same shape `plan-change.service.ts` already uses for a plan downgrade.
   *
   * A capability flag rather than a provider-name check in the service: the
   * service decides WHAT the customer asked for, and each adapter owns what
   * its provider does about it.
   */
  readonly defersAddonDecrease?: boolean;

  removeAddon(
    subscriptionId: number,
    itemType: ProviderItemType,
  ): Promise<void>;

  pause(subscriptionId: number): Promise<void>;
  resume(subscriptionId: number): Promise<void>;
  cancel(subscriptionId: number, atPeriodEnd: boolean): Promise<void>;

  /**
   * A signed link into the provider's hosted billing portal. `workspaceId` is
   * the workspace the caller is acting in: where the portal sends the person
   * back to. A provider with no such notion ignores it.
   */
  createPortalLink(
    subscriptionId: number,
    intent: PortalIntent,
    opts?: { workspaceId?: string },
  ): Promise<{ url: string }>;

  /** Newest first, at most `limit`. */
  listInvoices(
    subscriptionId: number,
    limit: number,
  ): Promise<ProviderInvoice[]>;

  getBillingProfile(subscriptionId: number): Promise<BillingProfile>;

  /**
   * Save the invoice name, address and tax ID at the provider, so they can be
   * edited in our settings page instead of the provider's portal.
   *
   * Optional: a provider without it keeps the portal as the only way to edit
   * them, and the overview says so (`billingDetailsEditable: false`). Throws
   * `BillingDetailsRejectedError` when the provider refuses a value.
   */
  updateBillingDetails?(
    subscriptionId: number,
    details: BillingDetailsUpdate,
  ): Promise<void>;
}
