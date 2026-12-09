import { BadRequestException } from '@nestjs/common';
import {
  asStripeChargeRefusal,
  STRIPE_CHARGE_REFUSED_MESSAGE,
} from './stripe-payment-error.util';

describe('asStripeChargeRefusal', () => {
  // `error_if_incomplete` answers a declined card, or one whose bank wants 3DS,
  // with HTTP 402 and leaves the subscription untouched. The customer must be
  // told nothing changed, not shown a 500.
  it('turns a 402 into the fixed customer message', () => {
    const err = asStripeChargeRefusal({ statusCode: 402 });
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err?.message).toBe(STRIPE_CHARGE_REFUSED_MESSAGE);
  });

  it('recognises a card error by its type', () => {
    expect(asStripeChargeRefusal({ type: 'StripeCardError' })).not.toBeNull();
  });

  it('leaves an ordinary error alone', () => {
    expect(asStripeChargeRefusal(new Error('boom'))).toBeNull();
  });

  // A Stripe outage is not the customer's card: it must stay a loud 500.
  it('leaves a Stripe server error alone', () => {
    expect(asStripeChargeRefusal({ statusCode: 500 })).toBeNull();
  });

  it('leaves non-objects alone', () => {
    expect(asStripeChargeRefusal(undefined)).toBeNull();
    expect(asStripeChargeRefusal('402')).toBeNull();
  });
});
