/**
 * Polar subscription statuses, translated to ours.
 *
 * Polar has NINE statuses where Paddle has five, and the three extra ones are
 * each a way to get this quietly wrong: `paused` (Polar supports pause/resume,
 * Lemon Squeezy does not), `trial_ended` (a trial that lapsed without
 * converting) and `incomplete_expired` (a checkout that was never paid).
 *
 * Two things differ from the other providers and both move real access:
 *
 * 1. **`canceled_at` is not a terminal signal.** Polar's own field
 *    description: "The subscription might still be active if
 *    `cancel_at_period_end` is `true`." So a subscription cancelled with three
 *    paid weeks left carries a non-null `canceled_at` the whole time. Reading
 *    it as "ended" would revoke a paying customer's access the moment they
 *    clicked cancel. Only the STATUS decides, which is why nothing here looks
 *    at that field.
 *
 * 2. **Cancel and revoke are different events.** `subscription.canceled` means
 *    SCHEDULED to end; `subscription.revoked` means access ends now. Treating
 *    the first as terminal is the classic Polar integration bug, and it is the
 *    same mistake as (1) arriving by webhook instead of by API read.
 */

/**
 * The statuses that END access.
 *
 * `canceled` is here because Polar only assigns it once the subscription has
 * actually lapsed — a cancellation still inside its paid period reads `active`
 * with `cancel_at_period_end: true`, which is handled below.
 *
 * What is deliberately NOT here:
 * - `past_due` — a customer whose card we are still retrying is still a
 *   customer; Polar dunning runs for days.
 * - `paused` — they keep what they already paid for.
 * - `unpaid` — dunning exhausted, but Polar leaves the subscription in place;
 *   our own `past_due` handling and the grace period own that decision, and
 *   revoking here would bypass both.
 * - `incomplete` — a checkout still in flight.
 *
 * `incomplete_expired` and `trial_ended` ARE terminal: the first is a checkout
 * that was abandoned and can never complete, the second a trial that ran out
 * without a payment. Neither will ever become active on its own, so leaving
 * them live would keep a non-paying row holding the account's single
 * `is_default` slot — which is what makes a later real signup fail with a
 * 23505 AFTER the money has been taken.
 */
export const POLAR_TERMINAL_STATUSES = new Set([
  'canceled',
  'incomplete_expired',
  'trial_ended',
]);

export function isPolarTerminal(status: string | null | undefined): boolean {
  return POLAR_TERMINAL_STATUSES.has((status ?? '').toLowerCase());
}

/**
 * Whether a status means Polar is still the account's provider.
 *
 * Distinct from `!isPolarTerminal` only in intent, and kept as its own
 * function because the two are read in different places: the webhook asks
 * "should this row die", the adapter asks "is there something here to act on".
 */
export function isPolarActive(status: string | null | undefined): boolean {
  return !isPolarTerminal(status);
}

export function mapPolarStatus(
  polarStatus: string | null | undefined,
  cancelAtPeriodEnd?: boolean | null,
): { status: string; cancelAtPeriodEnd: boolean } {
  // A pending cancellation is carried by its own boolean, unlike Paddle where
  // it is a `scheduled_change` object. Coerced rather than passed through: the
  // field is required in Polar's schema but this util is also fed webhook
  // bodies, where an absent key must read as false rather than undefined.
  const cancelPending = cancelAtPeriodEnd === true;

  switch ((polarStatus ?? '').toLowerCase()) {
    case 'trialing':
      return { status: 'trialing', cancelAtPeriodEnd: cancelPending };
    case 'paused':
      return { status: 'paused', cancelAtPeriodEnd: cancelPending };
    case 'past_due':
      return { status: 'past_due', cancelAtPeriodEnd: cancelPending };
    case 'unpaid':
      // Dunning is over and nothing was collected, but Polar has not ended the
      // subscription. Mapped to `past_due` rather than to a status of its own
      // because that is the state our billing pages, grace period and dunning
      // emails already understand — inventing a tenth word here would need
      // every one of those readers to learn it, and the one that did not would
      // fail open.
      return { status: 'past_due', cancelAtPeriodEnd: cancelPending };
    case 'incomplete':
      // A checkout still in flight. Not active yet, and not dead: the account
      // keeps whatever it had until a real event lands.
      return { status: 'incomplete', cancelAtPeriodEnd: cancelPending };
    case 'canceled':
    case 'incomplete_expired':
    case 'trial_ended':
      // Already over. `cancelAtPeriodEnd` is FALSE because there is no period
      // left to cancel at — our model uses it to mean "still running, ends
      // later", and leaving it true on a dead subscription shows an account as
      // cancelling when it has already gone.
      return { status: 'canceled', cancelAtPeriodEnd: false };
    case 'active':
      return { status: 'active', cancelAtPeriodEnd: cancelPending };
    default:
      // Fail open. An unrecognised status must not lock out someone paying; a
      // tenth Polar status would otherwise revoke access on arrival.
      return { status: 'active', cancelAtPeriodEnd: cancelPending };
  }
}

/** Polar order status -> our invoice vocabulary. */
export function mapPolarOrderStatus(
  status: string | null | undefined,
): 'paid' | 'pending' | 'failed' | 'refunded' | 'void' {
  switch ((status ?? '').toLowerCase()) {
    case 'paid':
      return 'paid';
    case 'refunded':
      return 'refunded';
    // A partial refund still took money, and the settings screen shows the
    // amount beside it. Calling it `refunded` would read as "you got it all
    // back" on an order the customer mostly paid.
    case 'partially_refunded':
      return 'paid';
    case 'void':
      return 'void';
    // `draft` and `pending` are both "not settled yet".
    default:
      return 'pending';
  }
}
