import {
  isPolarActive,
  isPolarTerminal,
  mapPolarOrderStatus,
  mapPolarStatus,
  POLAR_TERMINAL_STATUSES,
} from './polar-status.util';

/** Every status Polar's subscription schema can carry. */
const ALL_STATUSES = [
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
  'trial_ended',
] as const;

describe('isPolarTerminal', () => {
  it('is true for exactly three statuses and no others', () => {
    // Pinned as a whole set, not status by status, because the damage runs
    // both ways: an extra member revokes a paying customer's access, and a
    // missing one leaves a dead row holding the account's single `is_default`
    // slot — which is what makes a later real signup fail with a 23505 AFTER
    // the money has been taken.
    expect([...POLAR_TERMINAL_STATUSES].sort()).toEqual([
      'canceled',
      'incomplete_expired',
      'trial_ended',
    ]);
  });

  it('is true for canceled, incomplete_expired and trial_ended', () => {
    // `incomplete_expired` is a checkout that was abandoned and can never
    // complete; `trial_ended` a trial that ran out without a payment. Neither
    // will ever become active on its own.
    expect(isPolarTerminal('canceled')).toBe(true);
    expect(isPolarTerminal('incomplete_expired')).toBe(true);
    expect(isPolarTerminal('trial_ended')).toBe(true);
  });

  it('is false for past_due — the card is still being retried', () => {
    // Polar dunning runs for days. A customer we are still charging is still
    // a customer, and cutting them off mid-retry loses the recovery the
    // dunning exists to make.
    expect(isPolarTerminal('past_due')).toBe(false);
  });

  it('is false for paused — they keep what they already paid for', () => {
    // Polar supports pause/resume (Lemon Squeezy does not, which is how this
    // status gets forgotten). A paused subscription is a customer who intends
    // to come back, holding a period they have paid for.
    expect(isPolarTerminal('paused')).toBe(false);
  });

  it('is false for unpaid — our own grace period owns that call', () => {
    // Dunning is exhausted, but Polar deliberately leaves the subscription in
    // place. Our `past_due` handling and the grace period decide when access
    // ends; marking it terminal here would bypass both and revoke on the day
    // the last retry failed.
    expect(isPolarTerminal('unpaid')).toBe(false);
  });

  it('is false for incomplete — the checkout is still in flight', () => {
    // The account keeps whatever it had until a real event lands. Treating an
    // in-flight checkout as an ending would cancel the plan someone is in the
    // middle of buying.
    expect(isPolarTerminal('incomplete')).toBe(false);
  });

  it('is false for active and trialing', () => {
    expect(isPolarTerminal('active')).toBe(false);
    expect(isPolarTerminal('trialing')).toBe(false);
  });

  it('spells canceled with ONE l, as Polar does', () => {
    // `cancelled` is the Lemon Squeezy spelling, and this codebase holds both
    // providers. A set keyed on the wrong one would never match, so no Polar
    // subscription would ever read as ended.
    expect(isPolarTerminal('cancelled')).toBe(false);
  });

  it('is case-insensitive', () => {
    expect(isPolarTerminal('CANCELED')).toBe(true);
    expect(isPolarTerminal('Incomplete_Expired')).toBe(true);
  });

  it('is false for nothing at all rather than throwing', () => {
    expect(isPolarTerminal(null)).toBe(false);
    expect(isPolarTerminal(undefined)).toBe(false);
    expect(isPolarTerminal('')).toBe(false);
  });
});

describe('isPolarActive', () => {
  it('is the exact inverse of isPolarTerminal for every status', () => {
    // The two read in different places — the webhook asks "should this row
    // die", the adapter asks "is there something here to act on" — so they
    // can drift into disagreeing, and a status that is neither active nor
    // terminal is a row no code path handles.
    for (const status of ALL_STATUSES) {
      expect(isPolarActive(status)).toBe(!isPolarTerminal(status));
    }
    for (const empty of [null, undefined, '', 'some_tenth_status']) {
      expect(isPolarActive(empty)).toBe(!isPolarTerminal(empty));
    }
  });
});

describe('mapPolarStatus', () => {
  it('maps all NINE statuses Polar can send', () => {
    // Polar has nine where Paddle has five. An unmapped one falls through to
    // the default, which fails OPEN — so a status silently missing from this
    // switch shows a dead subscription as active and bills nobody.
    expect(mapPolarStatus('incomplete').status).toBe('incomplete');
    expect(mapPolarStatus('incomplete_expired').status).toBe('canceled');
    expect(mapPolarStatus('trialing').status).toBe('trialing');
    expect(mapPolarStatus('active').status).toBe('active');
    expect(mapPolarStatus('past_due').status).toBe('past_due');
    expect(mapPolarStatus('canceled').status).toBe('canceled');
    expect(mapPolarStatus('unpaid').status).toBe('past_due');
    expect(mapPolarStatus('paused').status).toBe('paused');
    expect(mapPolarStatus('trial_ended').status).toBe('canceled');
  });

  it('maps unpaid to past_due rather than inventing a tenth word', () => {
    // `past_due` is the state our billing pages, grace period and dunning
    // emails already understand. A status of its own would need every one of
    // those readers to learn it, and the one that did not would fail open.
    expect(mapPolarStatus('unpaid')).toEqual({
      status: 'past_due',
      cancelAtPeriodEnd: false,
    });
  });

  it('maps trial_ended and incomplete_expired to canceled', () => {
    // Both are over for good. Leaving them under their own name would mean
    // every consumer that checks for `canceled` misses them.
    expect(mapPolarStatus('trial_ended')).toEqual({
      status: 'canceled',
      cancelAtPeriodEnd: false,
    });
    expect(mapPolarStatus('incomplete_expired')).toEqual({
      status: 'canceled',
      cancelAtPeriodEnd: false,
    });
  });

  it('carries a pending cancellation on every live status', () => {
    // Polar keeps a cancelled-at-period-end subscription at its live status
    // and records the intent in `cancel_at_period_end`. Reading the status
    // alone would leave this false, so the billing page would show no end
    // date and the customer would have no sign their cancellation registered.
    for (const status of [
      'active',
      'trialing',
      'paused',
      'past_due',
      'unpaid',
      'incomplete',
    ]) {
      expect(mapPolarStatus(status, true).cancelAtPeriodEnd).toBe(true);
    }
  });

  it('clears cancelAtPeriodEnd on EVERY terminal status, flag or not', () => {
    // There is no period left to cancel at. Our model uses the flag to mean
    // "still running, ends later", so leaving it true on a dead subscription
    // shows an account as cancelling when it has already gone.
    for (const status of ['canceled', 'incomplete_expired', 'trial_ended']) {
      expect(mapPolarStatus(status, true)).toEqual({
        status: 'canceled',
        cancelAtPeriodEnd: false,
      });
    }
  });

  it('treats an absent cancel flag as false, not undefined', () => {
    // The field is required in Polar's schema, but this util is also fed
    // webhook bodies where the key can be missing. `undefined` would survive
    // into a boolean column.
    expect(mapPolarStatus('active').cancelAtPeriodEnd).toBe(false);
    expect(mapPolarStatus('active', null).cancelAtPeriodEnd).toBe(false);
    expect(mapPolarStatus('active', false).cancelAtPeriodEnd).toBe(false);
  });

  it('is case-insensitive', () => {
    expect(mapPolarStatus('ACTIVE').status).toBe('active');
    expect(mapPolarStatus('Past_Due').status).toBe('past_due');
    expect(mapPolarStatus('TRIAL_ENDED').status).toBe('canceled');
  });

  it('fails OPEN on an unknown, null or missing status', () => {
    // An unrecognised tenth status must not revoke a paying customer's
    // access. Polar adding one is a product change on their side; locking out
    // everyone who holds it would be an outage on ours.
    expect(mapPolarStatus('some_tenth_status')).toEqual({
      status: 'active',
      cancelAtPeriodEnd: false,
    });
    expect(mapPolarStatus(null)).toEqual({
      status: 'active',
      cancelAtPeriodEnd: false,
    });
    expect(mapPolarStatus(undefined)).toEqual({
      status: 'active',
      cancelAtPeriodEnd: false,
    });
    expect(mapPolarStatus('')).toEqual({
      status: 'active',
      cancelAtPeriodEnd: false,
    });
  });

  it('keeps a pending cancellation even on an unknown status', () => {
    // Failing open on the status must not also discard the one field we DID
    // understand, or a customer who cancelled would see no end date.
    expect(mapPolarStatus('some_tenth_status', true)).toEqual({
      status: 'active',
      cancelAtPeriodEnd: true,
    });
  });
});

describe('mapPolarOrderStatus', () => {
  it('maps all six Polar order statuses', () => {
    expect(mapPolarOrderStatus('paid')).toBe('paid');
    expect(mapPolarOrderStatus('refunded')).toBe('refunded');
    expect(mapPolarOrderStatus('partially_refunded')).toBe('paid');
    expect(mapPolarOrderStatus('void')).toBe('void');
    expect(mapPolarOrderStatus('draft')).toBe('pending');
    expect(mapPolarOrderStatus('pending')).toBe('pending');
  });

  it('maps partially_refunded to paid, because it still took money', () => {
    // The settings screen shows the amount beside the label. Calling a
    // partial refund `refunded` reads as "you got it all back" on an order
    // the customer mostly paid — and invites a support ticket we would have
    // to answer by correcting our own invoice list.
    expect(mapPolarOrderStatus('partially_refunded')).toBe('paid');
  });

  it('maps draft and pending alike — both are "not settled yet"', () => {
    // A `draft` order is not a failure and not a payment. Reading it as
    // either would show a receipt for money that has not moved, or an error
    // for an order that is simply still being assembled.
    expect(mapPolarOrderStatus('draft')).toBe('pending');
    expect(mapPolarOrderStatus('pending')).toBe('pending');
  });

  it('is case-insensitive', () => {
    expect(mapPolarOrderStatus('PAID')).toBe('paid');
    expect(mapPolarOrderStatus('Partially_Refunded')).toBe('paid');
  });

  it('falls back to pending for an unknown, null or missing status', () => {
    // `pending` is the only safe default: it neither credits the customer
    // with a payment nor shows them a failure that did not happen.
    expect(mapPolarOrderStatus('some_new_status')).toBe('pending');
    expect(mapPolarOrderStatus(null)).toBe('pending');
    expect(mapPolarOrderStatus(undefined)).toBe('pending');
    expect(mapPolarOrderStatus('')).toBe('pending');
  });
});
