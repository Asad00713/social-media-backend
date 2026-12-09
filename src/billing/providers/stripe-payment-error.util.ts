import { BadRequestException } from '@nestjs/common';

/**
 * What the customer reads when Stripe refuses a charge we asked for now.
 *
 * Every call that charges on the spot (an upgrade, a new add-on, a higher
 * add-on quantity) sends `payment_behavior: 'error_if_incomplete'`. Stripe then
 * answers a declined card, or a bank that wants 3-D Secure, with HTTP 402 and
 * does NOT apply the change. So "nothing changed" is a fact, not a guess.
 */
export const STRIPE_CHARGE_REFUSED_MESSAGE =
  'Your card was not charged and nothing changed. Your bank declined the ' +
  'payment or asked to confirm it. Update your card from Billing and try again.';

/**
 * The customer-facing error for a refused Stripe charge, or null for any other
 * error. A null means "rethrow as is": a Stripe outage or a bug must stay a
 * loud 500, not be dressed up as the customer's card.
 */
export function asStripeChargeRefusal(
  err: unknown,
): BadRequestException | null {
  if (typeof err !== 'object' || err === null) return null;
  const e = err as { statusCode?: unknown; type?: unknown };
  if (e.statusCode === 402 || e.type === 'StripeCardError') {
    return new BadRequestException(STRIPE_CHARGE_REFUSED_MESSAGE);
  }
  return null;
}
