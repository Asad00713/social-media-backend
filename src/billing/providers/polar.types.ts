/**
 * The parts of Polar's HTTP API this adapter reads.
 *
 * Hand-written rather than pulled from `@polar-sh/sdk`, for the same reason
 * `paddle.types.ts` is: the interface here is OUR billing intent, the adapter
 * already owns the mapping, and the SDK is published as an ALPHA
 * (`1.0.0-alpha.x`) whose surface moves on its own schedule. Every field below
 * was read out of Polar's own OpenAPI document rather than typed from memory —
 * a copy is committed at `docs/billing/polar-openapi-2026-10.json`, and
 * `polar.client.ts` pins `Polar-Version: 2026-10` so the shapes cannot drift
 * under us.
 *
 * Amounts are INTEGER CENTS throughout, unlike Paddle's decimal strings.
 */

/**
 * `GET /v1/subscriptions/{id}` → `status`. All NINE values, verbatim from the
 * spec's `SubscriptionStatus` enum.
 *
 * Three of these are easy to forget and each has teeth:
 * - `paused` — Polar supports pause/resume, which Lemon Squeezy does not.
 * - `trial_ended` — a trial that lapsed WITHOUT converting.
 * - `incomplete_expired` — a checkout that was never paid.
 */
export type PolarSubscriptionStatus =
  | 'incomplete'
  | 'incomplete_expired'
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'paused'
  | 'trial_ended';

/** Note the single "l": Polar spells it `canceled`, as Paddle does. */
export const POLAR_CANCELED: PolarSubscriptionStatus = 'canceled';

/**
 * How Polar bills a mid-cycle change (`proration_behavior`).
 *
 * Verbatim from the spec's `SubscriptionProrationBehavior`. Deliberately NOT
 * Stripe's vocabulary (`create_prorations` / `always_invoice` / `none`) and not
 * Paddle's (`prorated_immediately` / `do_not_bill`) — three providers, three
 * spellings for the same intent, which is why `PaymentProviderAdapter` carries
 * a DIRECTION instead of a mode.
 *
 * The field is optional in Polar's API, and that is a trap rather than a
 * convenience: its description says "If not provided, will use the default
 * organization setting". So omitting it hands the decision to a toggle in the
 * dashboard — a setting someone can change without touching this repo, that
 * would silently alter how real customers are billed mid-cycle. Every call
 * site here states one.
 */
export type PolarProrationBehavior =
  | 'invoice'
  | 'prorate'
  | 'next_period'
  | 'reset';

/**
 * One subscription.
 *
 * `product_id` is SINGULAR and required, and there is no `items` array — that
 * is the whole shape of this provider. A Polar subscription carries exactly one
 * product, so an account on Pro with three add-ons is FOUR subscriptions, and
 * this adapter fans out the way `lemonsqueezy.adapter.ts` does rather than
 * patching an items list the way Paddle's does. (`Order` DOES carry `items`,
 * so the spec draws the distinction deliberately.)
 */
export interface PolarSubscription {
  id: string;
  status: PolarSubscriptionStatus;
  /** The ID of the subscribed product. One, not a list. */
  product_id: string;
  customer_id: string;

  /**
   * The customer, nested on every subscription event.
   *
   * `external_id` is THE AUTHORITATIVE LINK to our account, and the reason
   * this is declared rather than left to `customer_id` alone. It holds what
   * our adapter sent as `external_customer_id` on the checkout; Polar's spec
   * says it "must be unique within the organization" and that "Once set, it
   * can't be updated."
   *
   * That immutability is what makes it a security boundary. `metadata.user_id`
   * names the same account but is set by whoever OPENED the checkout, so a
   * customer crafting their own checkout against Polar's public API can put
   * any uuid there — and the webhook that trusted it would attach their
   * subscription to a stranger's account.
   *
   * Optional, and nullable, because Polar's schema does not list `external_id`
   * as required: a subscription created outside our checkout flow (an operator
   * in the dashboard) carries none.
   */
  customer?: {
    id?: string;
    email?: string | null;
    external_id?: string | null;
  } | null;
  /** Integer cents. */
  amount?: number;
  currency?: string;

  current_period_start?: string | null;
  current_period_end?: string | null;

  /**
   * Whether the subscription ends when the current period does.
   *
   * This is the ONLY reliable signal for a pending cancellation. See
   * `canceled_at` below for the one that is not.
   */
  cancel_at_period_end: boolean;

  /**
   * When the subscription WAS canceled.
   *
   * Spec, verbatim: "The subscription might still be active if
   * `cancel_at_period_end` is `true`." So a non-null value here does NOT mean
   * access should end — reading it as terminal would cut off a customer who
   * cancelled and has three more paid weeks. `polar-status.util.ts` gates on
   * `status` instead, and this field is carried only to record WHEN.
   */
  canceled_at?: string | null;

  /** When the subscription WILL end (future intent). */
  ends_at?: string | null;
  /** When it DID end (past fact). Not the same field as `ends_at`. */
  ended_at?: string | null;

  trial_start?: string | null;
  trial_end?: string | null;
  started_at?: string | null;
  past_due_at?: string | null;

  /** Pause is period-end only; there is no "pause now" in Polar. */
  pause_at_period_end?: boolean;
  paused_at?: string | null;
  resumes_at?: string | null;

  /**
   * Our own keys, set on the checkout and copied here by Polar.
   *
   * Spec, verbatim: "Metadata set on the checkout will be copied to the
   * resulting order and/or subscription." That is what lets the webhook find
   * the workspace without a reverse lookup.
   *
   * Values come back as `string | number | boolean`, so a numeric id sent as a
   * string may return as either — every read narrows rather than casting.
   */
  metadata?: Record<string, unknown> | null;

  /**
   * Unit count for a unit-based subscription; null for every other kind.
   *
   * Quoted from the API schema: "The number of units for unit-based
   * subscriptions. None for non-unit subscriptions." Our add-ons ARE
   * unit-based — `purchaseAddon` sends `units` on the checkout and
   * `changeAddonQuantity` PATCHes it — so this is the provider's own record
   * of the quantity it bills, and the only trustworthy source for it.
   */
  units?: number | null;

  /**
   * Present when a change is deferred to the next period.
   *
   * `units` is declared here because a DECREASE is the common deferred case
   * and this is the only record of it. `changeAddonQuantity` sends
   * `proration_behavior: 'next_period'` on a cut, which leaves the live
   * `units` untouched and parks the new number here until `applies_at` —
   * verified against `PendingSubscriptionUpdate` in the 2026-10 schema, where
   * `units` is a REQUIRED (nullable) field, and against the sandbox API.
   *
   * Reading it is what lets the renewal event apply a cut the customer has
   * already been billed through, instead of our own tables taking the
   * capacity away the moment they asked for it. Null means \"this field is
   * not changing\" — NOT zero, so every reader checks the TYPE, never the
   * truthiness.
   */
  pending_update?: {
    applies_at?: string | null;
    product_id?: string | null;
    units?: number | null;
    seats?: number | null;
  } | null;
}

/**
 * `GET /v1/orders/` → `items[]`. Polar has NO separate invoice resource: an
 * order IS the billing record.
 */
export type PolarOrderStatus =
  | 'draft'
  | 'pending'
  | 'paid'
  | 'refunded'
  | 'partially_refunded'
  | 'void';

/**
 * One order.
 *
 * Polar exposes SEVEN amount fields. `total_amount` is the one that answers
 * "what did the customer pay": it is after discounts AND taxes.
 * `subtotal_amount` excludes both and `net_amount` excludes tax, so either
 * would under-report a real charge on an invoice list.
 */
export interface PolarOrder {
  id: string;
  status: PolarOrderStatus;
  /** Whether the order has been paid for. A boolean beside the status. */
  paid?: boolean;
  created_at: string;
  currency?: string;
  /** Integer cents, after discounts and taxes. */
  total_amount?: number;
  subscription_id?: string | null;
  customer_id?: string;
  invoice_number?: string | null;
  /**
   * Whether a PDF exists YET.
   *
   * Invoices are generate-then-fetch: `GET /v1/orders/{id}/invoice` 404s until
   * a `POST` to the same path has queued one (202 Accepted, asynchronous). A
   * GET-first reader therefore fails on most orders, which is why
   * `listInvoices` leaves `downloadUrl` null rather than fetching N PDFs.
   */
  is_invoice_generated?: boolean;
}

/** `GET /v1/orders/{id}/invoice`. The only required field is the url. */
export interface PolarOrderInvoice {
  url: string;
}

/**
 * A customer.
 *
 * Polar's `Customer` is a `oneOf` discriminated on `type`
 * (`individual` | `team`), so the discriminant is carried here rather than
 * flattened — a single flat interface would be wrong for team customers.
 */
export interface PolarCustomer {
  id: string;
  email: string;
  type?: 'individual' | 'team';
  name?: string | null;
  billing_name?: string | null;
  /**
   * Our user id in Polar's records.
   *
   * Spec, verbatim: "Once set, it can't be updated." So this must be an
   * immutable key — the user's UUID, never an email, which people change.
   */
  external_id?: string | null;
  billing_address?: { country?: string | null } | null;
}

/** `POST /v1/checkouts/` → the hosted checkout. */
export interface PolarCheckout {
  id: string;
  /** Where the customer can access the checkout session. */
  url: string;
  status?: 'open' | 'expired' | 'confirmed' | 'succeeded' | 'failed';
}

/** `POST /v1/customer-sessions/` → a portal session. */
export interface PolarCustomerSession {
  id: string;
  token: string;
  /** The field to redirect to. NOT `url`, as the checkout's is. */
  customer_portal_url: string;
  expires_at?: string;
}

/**
 * Polar's list envelope: `{ items, pagination }`.
 *
 * `pagination.max_page` bounds the loop. Note the API's default `limit` is
 * TEN, not "all" — a list call that omits it silently returns the first ten
 * rows and looks complete.
 */
export interface PolarListResponse<T> {
  items: T[];
  pagination?: { total_count?: number; max_page?: number };
}
