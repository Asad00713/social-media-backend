// src/billing/providers/stripe.adapter.spec.ts
import { StripeAdapter } from './stripe.adapter';
import { AppLinks } from '../../email/links/app-links';
import {
  invoiceLineItems,
  invoices,
  paymentMethods,
  providerSubscriptions,
  stripeCustomers,
  subscriptions,
  users,
  workspace,
} from '../../drizzle/schema';
// The REAL liveness predicate every billing branch reads. Asserting the
// status STRING alone would pass for a spelling the deny-list ignores, which
// is exactly how `removed` shipped.
import { isLive } from '../services/provider-subscription.util';
import { STRIPE_CHARGE_REFUSED_MESSAGE } from './stripe-payment-error.util';

/**
 * The `id` a drizzle `eq(column, value)` binds, so the update fake can land
 * its patch on the right row. Returns undefined for any other shape, which
 * the caller treats as "apply to all" — the pre-existing behaviour.
 */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
function boundId(condition: unknown): unknown {
  const chunks = (condition as any)?.queryChunks as unknown[] | undefined;
  if (!Array.isArray(chunks)) return undefined;
  for (const chunk of chunks) {
    if (chunk && typeof chunk === 'object' && 'value' in (chunk as any)) {
      const v = (chunk as any).value;
      if (!Array.isArray(v)) return v;
    }
  }
  return undefined;
}
/* eslint-enable @typescript-eslint/no-unsafe-member-access */
/* eslint-enable @typescript-eslint/no-unsafe-assignment */

function makeAdapter(rows: Record<string, unknown>[] = []) {
  /** Every row payload handed to `db.insert(...).values(...)`, in order. */
  const inserts: Record<string, unknown>[] = [];
  /** Every payload handed to `db.update(...).set(...)`, in order. */
  const updates: Record<string, unknown>[] = [];
  const db = {
    select: jest.fn().mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockResolvedValue(rows),
      }),
    }),
    /**
     * `update` APPLIES its patch to the seeded rows, it does not only record
     * it. The recording alone made the store lie to any code that read back
     * after writing — and `rehomeDefault` does exactly that: it re-reads the
     * account to find an heir, so against a non-applying fake it still saw the
     * row it had just released as holding a live default, took its
     * early-return, and wrote nothing. The test then "failed" for a defect in
     * the fake rather than in the adapter.
     *
     * The `where` is still unconstrained, so the patch lands on the row the
     * caller identified by position — sufficient here because every update in
     * this adapter is `eq(providerSubscriptions.id, <row>.id)` and the tests
     * seed rows with distinct ids.
     */
    update: jest.fn().mockReturnValue({
      set: jest.fn((v: Record<string, unknown>) => {
        updates.push(v);
        return {
          where: jest.fn((cond: unknown) => {
            const id = boundId(cond);
            for (const row of rows) {
              if (id === undefined || row.id === id) Object.assign(row, v);
            }
            return Promise.resolve(undefined);
          }),
        };
      }),
    }),
    insert: jest.fn().mockReturnValue({
      values: jest.fn((v: Record<string, unknown>) => {
        inserts.push(v);
        return { onConflictDoUpdate: jest.fn().mockResolvedValue(undefined) };
      }),
    }),
  };
  const createPreview = jest
    .fn<Promise<unknown>, [Record<string, any>, Record<string, unknown>?]>()
    .mockResolvedValue({
      currency: 'usd',
      lines: { data: [], has_more: false },
    });
  // Every subscription we create is on API 2025-12-15.clover, where Stripe's
  // default billing mode is `flexible`.
  const retrieveSubscription = jest
    .fn<
      Promise<unknown>,
      [string, Record<string, unknown>?, Record<string, unknown>?]
    >()
    .mockResolvedValue({ id: 'sub_1', billing_mode: { type: 'flexible' } });
  const stripe = {
    getClient: jest.fn(() => ({
      invoices: { createPreview },
      subscriptions: { retrieve: retrieveSubscription },
    })),
    addSubscriptionItem: jest.fn().mockResolvedValue({ id: 'si_new' }),
    updateSubscriptionItem: jest.fn().mockResolvedValue({ id: 'si_new' }),
    updateSubscription: jest
      .fn<Promise<unknown>, [string, Record<string, unknown>]>()
      .mockResolvedValue({ id: 'sub_1' }),
    deleteSubscriptionItem: jest.fn().mockResolvedValue(undefined),
    pauseSubscription: jest.fn().mockResolvedValue(undefined),
    resumeSubscription: jest.fn().mockResolvedValue(undefined),
    cancelSubscription: jest.fn().mockResolvedValue(undefined),
    createCheckoutSession: jest
      .fn<
        Promise<{ url: string }>,
        [{ successUrl: string; cancelUrl: string; automaticTax: boolean }]
      >()
      .mockResolvedValue({ url: 'https://stripe.test/c/1' }),
  };
  const customers = {
    getOrCreateStripeCustomer: jest
      .fn()
      .mockResolvedValue({ stripeCustomerId: 'cus_1' }),
  };
  const catalogue = { resolveRef: jest.fn().mockResolvedValue('price_1') };
  const adapter = new StripeAdapter(
    db as never,
    stripe as never,
    customers as never,
    catalogue as never,
    {} as never,
  );
  // `rows` is the live store: the update fake mutates it, so reading it back
  // after a call shows the RESULTING STATE rather than only the patch.
  return {
    adapter,
    stripe,
    createPreview,
    retrieveSubscription,
    customers,
    catalogue,
    inserts,
    updates,
    rows,
  };
}

describe('StripeAdapter', () => {
  it('identifies itself as stripe', () => {
    expect(makeAdapter().adapter.name).toBe('stripe');
  });

  // Layer 1 has to actually FIRE, or it is a guard that guards nothing. If the
  // registry ever hands this adapter a Lemon Squeezy subscription — a routing
  // bug — it must refuse rather than quietly charging the wrong provider.
  it('refuses to act on a subscription billed by another provider', async () => {
    const { adapter } = makeAdapter([
      {
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        provider: 'lemonsqueezy',
        isDefault: true,
      },
    ]);
    await expect(adapter.cancel(1, true)).rejects.toThrow(/lemonsqueezy/i);
  });

  // Stripe can add an item and invoice server-side, so nothing is redirected.
  it('completes an add-on purchase without a checkout redirect', async () => {
    const { adapter } = makeAdapter([
      {
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        provider: 'stripe',
      },
    ]);
    const result = await adapter.purchaseAddon(1, 'EXTRA_CHANNEL', 3);
    expect(result).toEqual({ status: 'completed', quantity: 3 });
  });

  it('cancels through the existing StripeService', async () => {
    const { adapter, stripe } = makeAdapter([
      {
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        provider: 'stripe',
      },
    ]);
    await adapter.cancel(1, true);
    expect(stripe.cancelSubscription).toHaveBeenCalledWith('sub_1', true);
  });

  // The is_default hazard this fix closes: an immediate cancel is genuine
  // termination, the same shape endStripeProviderRows exists for, and must
  // free the single slot provider_subscriptions_one_default_idx allows.
  // Before the fix the row was left isDefault:true after `providerStatus:
  // 'canceled'` was written, squatting the slot until the
  // subscription.deleted webhook eventually self-healed it.
  it('drops is_default on an immediate cancel, freeing the slot for another provider', async () => {
    const { adapter, updates } = makeAdapter([
      {
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        provider: 'stripe',
        isDefault: true,
      },
    ]);

    await adapter.cancel(1, false);

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      providerStatus: 'canceled',
      isDefault: false,
    });
  });

  // C1, on the adapter's own termination path. Dropping the flag is only half
  // of it: `is_default` names the provider billing THE ACCOUNT, and this
  // UPDATE touches one Stripe row, so mid-cutover a live Lemon Squeezy row
  // survives untouched. Zero defaults on an account Lemon Squeezy still
  // charges makes `hasLiveBasePlan` answer false for a paying customer and
  // opens a SECOND subscription through the FREE->paid branch.
  it('hands is_default to a live LEMON SQUEEZY row on an immediate cancel', async () => {
    const { adapter, updates } = makeAdapter([
      {
        id: 1,
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        provider: 'stripe',
        providerStatus: 'active',
        isDefault: true,
      },
      {
        id: 2,
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'ls_sub_1',
        provider: 'lemonsqueezy',
        providerStatus: 'active',
        isDefault: false,
      },
    ]);

    await adapter.cancel(1, false);

    // Two writes: the Stripe row released it, and the live Lemon Squeezy row
    // was handed it. The second write is the one that was missing.
    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({
      providerStatus: 'canceled',
      isDefault: false,
    });
    expect(updates[1]).toMatchObject({ isDefault: true });
  });

  it('leaves the flag on Stripe for a SCHEDULED cancel, which is still billing', async () => {
    // `atPeriodEnd = true` keeps `is_default` on the Stripe row, so there is
    // no vacancy and the flag must not move to Lemon Squeezy — doing so would
    // raise 23505 against the partial unique index while Stripe still bills.
    //
    // HONEST ABOUT WHAT THIS PINS. Calling `rehomeDefault` here anyway would
    // be a no-op, because its first guard sees the still-live Stripe row
    // holding the flag and returns — verified by mutation (`if (true)` in
    // place of `if (!atPeriodEnd)` breaks nothing). So this asserts the
    // OUTCOME, which is what matters and stays true either way; the
    // `!atPeriodEnd` condition is belt-and-braces over that guard, not the
    // thing keeping the account correct.
    const { adapter, updates, rows } = makeAdapter([
      {
        id: 1,
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        provider: 'stripe',
        providerStatus: 'active',
        isDefault: true,
      },
      {
        id: 2,
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'ls_sub_1',
        provider: 'lemonsqueezy',
        providerStatus: 'active',
        isDefault: false,
      },
    ]);

    await adapter.cancel(1, true);

    expect(updates).toHaveLength(1);
    expect(updates[0]).not.toHaveProperty('isDefault');
    // The outcome: Stripe still holds it, Lemon Squeezy did not take it.
    const [stripeRow, lsRow] = rows;
    expect(stripeRow.isDefault).toBe(true);
    expect(lsRow.isDefault).toBe(false);
  });

  // The counterpart: a scheduled (at-period-end) cancel is still billing
  // until the period ends, so it must NOT drop is_default the way an
  // immediate cancel does — the account is still the default provider until
  // then.
  it('keeps is_default on a scheduled cancel, since billing continues to period end', async () => {
    const { adapter, updates } = makeAdapter([
      {
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        provider: 'stripe',
        isDefault: true,
      },
    ]);

    await adapter.cancel(1, true);

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ providerStatus: 'cancel_scheduled' });
    expect(updates[0]).not.toHaveProperty('isDefault');
  });

  // The line-62 hazard: this call used to run before the plan was even read,
  // creating a Stripe customer for accounts that would never use Stripe. It
  // now lives inside the adapter, so it cannot run for anyone else.
  it('creates the Stripe customer inside the adapter, not the caller', async () => {
    const { adapter, customers } = makeAdapter();
    await adapter.createCheckout('user-1', 'PRO', 'ws-1');
    expect(customers.getOrCreateStripeCustomer).toHaveBeenCalledWith('user-1');
  });

  it('returns the Stripe checkout url', async () => {
    const { adapter } = makeAdapter();
    await expect(
      adapter.createCheckout('user-1', 'PRO', 'ws-1'),
    ).resolves.toEqual({ url: 'https://stripe.test/c/1' });
  });

  describe('checkout return pages and tax', () => {
    const ENV = { ...process.env };
    beforeEach(() => {
      process.env.FRONTEND_URL = 'https://app.test';
      delete process.env.STRIPE_AUTOMATIC_TAX;
    });
    afterEach(() => {
      process.env = { ...ENV };
    });

    function sessionParams(stripe: ReturnType<typeof makeAdapter>['stripe']) {
      return stripe.createCheckoutSession.mock.calls[0][0];
    }

    // Paying inside signup must come back to the plan step, which waits for
    // the webhook and says "You're on Pro". The plans page is a workspace
    // route the onboarding guard bounces an un-onboarded user away from,
    // dropping `?checkout=success` on the way.
    it('returns to the onboarding plan step when asked', async () => {
      const { adapter, stripe } = makeAdapter();
      await adapter.createCheckout('user-1', 'PRO', 'ws-1', {
        returnTo: 'onboarding',
      });
      expect(sessionParams(stripe).successUrl).toBe(
        'https://app.test/onboarding/plan?checkout=success&session_id={CHECKOUT_SESSION_ID}',
      );
      expect(sessionParams(stripe).cancelUrl).toBe(
        'https://app.test/onboarding/plan?checkout=cancelled',
      );
    });

    it('returns to the workspace plans page by default', async () => {
      const { adapter, stripe } = makeAdapter();
      await adapter.createCheckout('user-1', 'PRO', 'ws-1');
      expect(sessionParams(stripe).successUrl).toBe(
        'https://app.test/w/ws-1/settings/plans?checkout=success&session_id={CHECKOUT_SESSION_ID}',
      );
      expect(sessionParams(stripe).cancelUrl).toBe(
        'https://app.test/w/ws-1/settings/plans?checkout=cancelled',
      );
    });

    // Tax is the owner's legal decision, made in Railway, not in code. Only
    // the exact string turns it on, so a typo leaves it off rather than
    // charging tax nobody registered to collect.
    it.each([undefined, 'TRUE', '1', 'yes'])(
      'leaves tax off when STRIPE_AUTOMATIC_TAX is %p',
      async (value) => {
        if (value !== undefined) process.env.STRIPE_AUTOMATIC_TAX = value;
        const { adapter, stripe } = makeAdapter();
        await adapter.createCheckout('user-1', 'PRO', 'ws-1');
        expect(sessionParams(stripe).automaticTax).toBe(false);
      },
    );

    it('turns tax on with STRIPE_AUTOMATIC_TAX=true', async () => {
      process.env.STRIPE_AUTOMATIC_TAX = 'true';
      const { adapter, stripe } = makeAdapter();
      await adapter.createCheckout('user-1', 'PRO', 'ws-1');
      expect(sessionParams(stripe).automaticTax).toBe(true);
    });
  });

  // Regression pin for the line-115 hazard: `updateSubscriptionItem` has no
  // `price` field on Stripe's API — it can only change `quantity`. Changing
  // plan means changing which price the item points at, which is a
  // subscription-level call (`items: [{ id, price }]`). Without this test the
  // adapter could write the new plan into our DB while Stripe kept billing
  // the old one, silently.
  it('sends the new price id to Stripe when changing plan', async () => {
    const { adapter, stripe, catalogue } = makeAdapter([
      {
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_base',
        provider: 'stripe',
      },
    ]);
    catalogue.resolveRef.mockResolvedValue('price_pro');

    await adapter.changePlan(1, 'PRO', 'down');

    expect(stripe.updateSubscription).toHaveBeenCalledWith('sub_1', {
      items: [{ id: 'si_base', price: 'price_pro' }],
      proration_behavior: 'none',
    });
  });

  // Basic on the 1st, Max on the 15th: the customer pays the difference for
  // the half month left, now — not a full month, and not nothing until the
  // renewal. `always_invoice` makes Stripe compute that split and collect it
  // in the same call; `error_if_incomplete` makes the swap all-or-nothing, so
  // a declined card leaves the customer on Basic instead of on unpaid Max.
  it('charges an upgrade now and refuses it whole if payment fails', async () => {
    const { adapter, stripe } = makeAdapter([
      {
        id: 1,
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_base',
        provider: 'stripe',
      },
    ]);

    await adapter.changePlan(1, 'MAX', 'up');

    expect(stripe.updateSubscription).toHaveBeenCalledWith(
      'sub_1',
      expect.objectContaining({
        proration_behavior: 'always_invoice',
        payment_behavior: 'error_if_incomplete',
      }),
    );
  });

  // The period was invoiced at the old price and the customer keeps the old
  // plan until it ends, so a downgrade must neither charge nor credit now.
  it('bills nothing now on a downgrade', async () => {
    const { adapter, stripe } = makeAdapter([
      {
        id: 1,
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_base',
        provider: 'stripe',
      },
    ]);

    await adapter.changePlan(1, 'BASIC', 'down');

    const params = stripe.updateSubscription.mock.calls[0][1];
    expect(params.proration_behavior).toBe('none');
    expect(params).not.toHaveProperty('payment_behavior');
  });

  // Cancel at period end, then pick another plan: the customer is choosing to
  // stay. Leaving Stripe's cancel flag on charged the upgrade and then ended
  // the subscription at the period end anyway.
  it('ends a scheduled cancellation in the same call when asked', async () => {
    const { adapter, stripe } = makeAdapter([
      {
        id: 1,
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_base',
        provider: 'stripe',
      },
    ]);

    await adapter.changePlan(1, 'MAX', 'up', { endCancellation: true });

    expect(stripe.updateSubscription.mock.calls[0][1]).toMatchObject({
      cancel_at_period_end: false,
      proration_behavior: 'always_invoice',
    });
  });

  it('leaves the cancel flag alone unless asked', async () => {
    const { adapter, stripe } = makeAdapter([
      {
        id: 1,
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_base',
        provider: 'stripe',
      },
    ]);

    await adapter.changePlan(1, 'BASIC', 'down');

    expect(stripe.updateSubscription.mock.calls[0][1]).not.toHaveProperty(
      'cancel_at_period_end',
    );
  });

  // Add-ons are priced per plan (a Max channel is cheaper than a Basic one),
  // so a plan change that moved only the base line left every add-on billing
  // at the old plan's price forever.
  it('swaps live add-on prices to the new plan in the same call', async () => {
    const { adapter, stripe, catalogue, rows } = makeAdapter([
      {
        id: 1,
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_base',
        provider: 'stripe',
        isDefault: true,
      },
      {
        id: 2,
        itemType: 'EXTRA_CHANNEL',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_ch',
        provider: 'stripe',
        providerStatus: 'active',
      },
      {
        id: 3,
        itemType: 'EXTRA_MEMBER',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_mem',
        provider: 'stripe',
        providerStatus: 'canceled',
      },
    ]);
    catalogue.resolveRef.mockImplementation(
      (_p: string, plan: string, item: string) =>
        Promise.resolve(`price_${plan}_${item}`),
    );

    await adapter.changePlan(1, 'MAX', 'up');

    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
    expect(stripe.updateSubscription.mock.calls[0][1].items).toEqual([
      { id: 'si_base', price: 'price_MAX_BASE_PLAN' },
      { id: 'si_ch', price: 'price_MAX_EXTRA_CHANNEL' },
    ]);
    expect(rows.find((r) => r.id === 1)?.providerPriceId).toBe(
      'price_MAX_BASE_PLAN',
    );
    expect(rows.find((r) => r.id === 2)?.providerPriceId).toBe(
      'price_MAX_EXTRA_CHANNEL',
    );
    expect(rows.find((r) => r.id === 3)?.providerPriceId).toBeUndefined();
  });

  // Swapping the base alone and then failing on an add-on price would leave
  // the account half-moved. Every price is looked up before Stripe is called.
  it('resolves every price before touching Stripe', async () => {
    const { adapter, stripe, catalogue } = makeAdapter([
      {
        id: 1,
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_base',
        provider: 'stripe',
      },
      {
        id: 2,
        itemType: 'EXTRA_CHANNEL',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_ch',
        provider: 'stripe',
        providerStatus: 'active',
      },
    ]);
    catalogue.resolveRef.mockImplementation(
      (_p: string, _plan: string, item: string) =>
        item === 'EXTRA_CHANNEL'
          ? Promise.reject(new Error('no price for MAX/EXTRA_CHANNEL'))
          : Promise.resolve('price_base'),
    );

    await expect(adapter.changePlan(1, 'MAX', 'up')).rejects.toThrow(
      'no price for MAX/EXTRA_CHANNEL',
    );
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it('turns a refused charge into the fixed message and writes nothing', async () => {
    const { adapter, stripe, updates } = makeAdapter([
      {
        id: 1,
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_base',
        provider: 'stripe',
      },
    ]);
    stripe.updateSubscription.mockRejectedValue({
      statusCode: 402,
      type: 'StripeCardError',
    });

    await expect(adapter.changePlan(1, 'MAX', 'up')).rejects.toThrow(
      STRIPE_CHARGE_REFUSED_MESSAGE,
    );
    expect(updates).toHaveLength(0);
  });

  // The migration-window hazard: during the LS -> Stripe cutover an account
  // can hold a row from EACH provider for the same itemType (this is by
  // design — see billing.schema.ts around the unique-per-(subscription,
  // provider, itemType) index). The Task 6 guard only inspects the isDefault
  // row, so it does not stop a later itemType lookup from picking the WRONG
  // provider's row. This pins that the Stripe row is the one selected.
  it('picks the Stripe row, not a same-itemType Lemon Squeezy row, during migration overlap', async () => {
    const { adapter, stripe } = makeAdapter([
      {
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'ls_sub_1',
        provider: 'lemonsqueezy',
        isDefault: false,
      },
      {
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        provider: 'stripe',
        isDefault: true,
      },
    ]);

    await adapter.cancel(1, true);

    expect(stripe.cancelSubscription).toHaveBeenCalledWith('sub_1', true);
  });

  /**
   * `is_default` marks the account's default PROVIDER, and 0032 enforces that
   * with a partial unique index — one true row per subscription. This insert
   * used to set it unconditionally, so an account that already had one (every
   * Stripe account, whose BASE_PLAN row carries it) hit a 23505 unique
   * violation AFTER `addSubscriptionItem` had already put the billable line on
   * the subscription: charged, 500'd, and no bookkeeping row written.
   *
   * It was also wrong when it landed — `pickDefaultProvider` returns whichever
   * row holds the flag, so the "scoped to the default provider" invariant that
   * `findItem` and `hasLiveBasePlan` rest on would depend on insert order.
   */
  it('does not claim the default-provider flag on an add-on row', async () => {
    const { adapter, inserts } = makeAdapter([
      {
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        provider: 'stripe',
        isDefault: true,
      },
    ]);

    await adapter.purchaseAddon(1, 'EXTRA_CHANNEL', 3);

    expect(inserts).toHaveLength(1);
    expect(inserts[0].itemType).toBe('EXTRA_CHANNEL');
    expect(inserts[0].isDefault).toBe(false);
  });
});

/**
 * What an upgrade charges today, priced by Stripe: a preview of the exact
 * update `changePlan` sends (same items, same `always_invoice`), keeping only
 * the proration lines, which are what that update invoices at once. The rest
 * of a preview is the next renewal, which is not charged today.
 */
describe('StripeAdapter.quotePlanChange', () => {
  const PLAN_ROWS = [
    {
      id: 1,
      itemType: 'BASE_PLAN',
      providerSubscriptionId: 'sub_1',
      providerItemId: 'si_base',
      provider: 'stripe',
      isDefault: true,
    },
    {
      id: 2,
      itemType: 'EXTRA_CHANNEL',
      providerSubscriptionId: 'sub_1',
      providerItemId: 'si_ch',
      provider: 'stripe',
      providerStatus: 'active',
    },
    {
      id: 3,
      itemType: 'EXTRA_MEMBER',
      providerSubscriptionId: 'sub_1',
      providerItemId: 'si_mem',
      provider: 'stripe',
      providerStatus: 'canceled',
    },
  ];

  const line = (item: string, amount: number, proration: boolean) => ({
    amount,
    parent: {
      type: 'subscription_item_details',
      subscription_item_details: { subscription_item: item, proration },
    },
  });

  function quoting(lines: unknown[], hasMore = false) {
    const made = makeAdapter(PLAN_ROWS.map((r) => ({ ...r })));
    made.catalogue.resolveRef.mockImplementation(
      (_p: string, plan: string, item: string) =>
        Promise.resolve(`price_${plan}_${item}`),
    );
    made.createPreview.mockResolvedValue({
      currency: 'usd',
      lines: { data: lines, has_more: hasMore },
    });
    return made;
  }

  it('previews the same update changePlan sends, at a fixed moment', async () => {
    const { adapter, createPreview } = quoting([]);
    jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_500);

    const quote = await adapter.quotePlanChange(1, 'MAX');

    expect(createPreview).toHaveBeenCalledTimes(1);
    const params = createPreview.mock.calls[0][0];
    expect(params.subscription).toBe('sub_1');
    expect(params.subscription_details).toEqual({
      items: [
        { id: 'si_base', price: 'price_MAX_BASE_PLAN' },
        { id: 'si_ch', price: 'price_MAX_EXTRA_CHANNEL' },
      ],
      proration_behavior: 'always_invoice',
      proration_date: 1_800_000_000,
    });
    // Handed back so the upgrade can be charged at that same second.
    expect(quote.prorationDate).toBe(1_800_000_000);
  });

  // Stripe prorates to the second: an upgrade confirmed a minute after the
  // quote charges a little less than it said, unless both use one moment.
  it('charges an upgrade at the moment it was quoted', async () => {
    const { adapter, stripe } = quoting([]);

    await adapter.changePlan(1, 'MAX', 'up', { prorationDate: 1_800_000_000 });

    expect(stripe.updateSubscription.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        proration_behavior: 'always_invoice',
        proration_date: 1_800_000_000,
      }),
    );
  });

  it('sends no proration moment when none was quoted, or for a downgrade', async () => {
    const { adapter, stripe } = quoting([]);

    await adapter.changePlan(1, 'MAX', 'up');
    await adapter.changePlan(1, 'BASIC', 'down', {
      prorationDate: 1_800_000_000,
    });

    for (const [, params] of stripe.updateSubscription.mock.calls) {
      expect(params).not.toHaveProperty('proration_date');
    }
  });

  it('keeps only the proration lines, each named by its item type', async () => {
    const { adapter } = quoting([
      line('si_base', -1450, true),
      line('si_base', 3950, true),
      line('si_ch', -250, true),
      line('si_ch', 150, true),
      // The next renewal: on the preview, not charged today.
      line('si_base', 7900, false),
      line('si_ch', 300, false),
    ]);

    const quote = await adapter.quotePlanChange(1, 'MAX');

    expect(quote).toEqual({
      currency: 'usd',
      creditBasis: 'last_billed',
      prorationDate: expect.any(Number),
      lines: [
        { itemType: 'BASE_PLAN', amountCents: -1450 },
        { itemType: 'BASE_PLAN', amountCents: 3950 },
        { itemType: 'EXTRA_CHANNEL', amountCents: -250 },
        { itemType: 'EXTRA_CHANNEL', amountCents: 150 },
      ],
    });
  });

  // Which price a credit line is at depends on the subscription's billing
  // mode: `classic` credits the price the item holds NOW, `flexible` the
  // amount it was last BILLED. After a scheduled downgrade the two differ, so
  // the caller must know which one Stripe used.
  it.each([
    ['flexible', 'last_billed'],
    ['classic', 'current_price'],
  ])('says a %s subscription credits at the %s', async (mode, basis) => {
    const { adapter, retrieveSubscription } = quoting([
      line('si_base', 3950, true),
    ]);
    retrieveSubscription.mockResolvedValue({
      id: 'sub_1',
      billing_mode: { type: mode },
    });

    const quote = await adapter.quotePlanChange(1, 'MAX');

    expect(retrieveSubscription).toHaveBeenCalledWith(
      'sub_1',
      expect.anything(),
      expect.anything(),
    );
    expect(quote.creditBasis).toBe(basis);
  });

  it('says it does not know the credit basis when Stripe names no billing mode', async () => {
    const { adapter, retrieveSubscription } = quoting([
      line('si_base', 3950, true),
    ]);
    retrieveSubscription.mockResolvedValue({ id: 'sub_1' });

    const quote = await adapter.quotePlanChange(1, 'MAX');

    expect(quote.creditBasis).toBeNull();
  });

  // With Stripe Tax on (STRIPE_AUTOMATIC_TAX), the subscription keeps
  // automatic tax and the upgrade invoice is taxed. A line's `amount` is
  // before exclusive tax, so the quote must add it: a $25.00 upgrade with 20%
  // VAT collects $30.00. Inclusive tax is already inside `amount`.
  it('adds the exclusive tax Stripe charges on each line, not tax already in its amount', async () => {
    const { adapter, createPreview } = quoting([]);
    createPreview.mockResolvedValue({
      currency: 'usd',
      automatic_tax: { enabled: true, status: 'complete' },
      lines: {
        has_more: false,
        data: [
          {
            ...line('si_base', -1450, true),
            taxes: [{ amount: -290, tax_behavior: 'exclusive' }],
          },
          {
            ...line('si_base', 3950, true),
            taxes: [{ amount: 790, tax_behavior: 'exclusive' }],
          },
          {
            ...line('si_ch', 150, true),
            taxes: [{ amount: 25, tax_behavior: 'inclusive' }],
          },
        ],
      },
    });

    const quote = await adapter.quotePlanChange(1, 'MAX');

    expect(quote.lines).toEqual([
      { itemType: 'BASE_PLAN', amountCents: -1740 },
      { itemType: 'BASE_PLAN', amountCents: 4740 },
      { itemType: 'EXTRA_CHANNEL', amountCents: 150 },
    ]);
  });

  // An automatic-tax invoice whose tax could not be computed is not a figure
  // anyone should be shown: the pre-tax sum would understate the charge.
  it('refuses to quote when Stripe could not compute the tax', async () => {
    const { adapter, createPreview } = quoting([]);
    createPreview.mockResolvedValue({
      currency: 'usd',
      automatic_tax: { enabled: true, status: 'requires_location_inputs' },
      lines: { has_more: false, data: [line('si_base', 3950, true)] },
    });

    await expect(adapter.quotePlanChange(1, 'MAX')).rejects.toThrow(/tax/i);
  });

  it('names no item type for a line on an item we do not hold', async () => {
    const { adapter } = quoting([line('si_unknown', 500, true)]);

    const quote = await adapter.quotePlanChange(1, 'MAX');

    expect(quote.lines).toEqual([{ itemType: null, amountCents: 500 }]);
  });

  // A preview lists its lines a page at a time; summing the first page of a
  // longer list would quote too little.
  it('refuses to quote from an incomplete list of lines', async () => {
    const { adapter } = quoting([line('si_base', 3950, true)], true);

    await expect(adapter.quotePlanChange(1, 'MAX')).rejects.toThrow(
      /more lines/i,
    );
  });

  it('changes nothing at Stripe', async () => {
    const { adapter, stripe } = quoting([line('si_base', 3950, true)]);

    await adapter.quotePlanChange(1, 'MAX');

    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });
});

/**
 * Which way an add-on quantity moves decides the money: up is charged now,
 * down bills nothing until renewal. The adapter knows the quantity Stripe is
 * billing (`providerQuantity`), so it decides — the service only asks for a
 * number.
 */
describe('StripeAdapter add-on quantity direction', () => {
  function addonRows(providerQuantity: number | null) {
    return [
      {
        id: 1,
        itemType: 'BASE_PLAN',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_base',
        provider: 'stripe',
        isDefault: true,
      },
      {
        id: 2,
        itemType: 'EXTRA_CHANNEL',
        providerSubscriptionId: 'sub_1',
        providerItemId: 'si_ch',
        provider: 'stripe',
        providerStatus: 'active',
        providerQuantity,
      },
    ];
  }

  it('raises an add-on as an up change', async () => {
    const { adapter, stripe } = makeAdapter(addonRows(2));
    await adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 3);
    expect(stripe.updateSubscriptionItem).toHaveBeenCalledWith(
      'si_ch',
      3,
      'up',
    );
  });

  it('lowers an add-on as a down change', async () => {
    const { adapter, stripe } = makeAdapter(addonRows(2));
    await adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 1);
    expect(stripe.updateSubscriptionItem).toHaveBeenCalledWith(
      'si_ch',
      1,
      'down',
    );
  });

  // An unknown previous quantity is treated as a purchase: Stripe prorates
  // from the quantity it really bills, so "up" never overcharges, while
  // "down" could hand out capacity without collecting for it.
  it('treats an unknown previous quantity as up', async () => {
    const { adapter, stripe } = makeAdapter(addonRows(null));
    await adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 1);
    expect(stripe.updateSubscriptionItem).toHaveBeenCalledWith(
      'si_ch',
      1,
      'up',
    );
  });

  it('records nothing when a higher quantity is refused', async () => {
    const { adapter, stripe, updates } = makeAdapter(addonRows(2));
    stripe.updateSubscriptionItem.mockRejectedValue({ statusCode: 402 });
    await expect(
      adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 3),
    ).rejects.toThrow(STRIPE_CHARGE_REFUSED_MESSAGE);
    expect(updates).toHaveLength(0);
  });

  it('writes no row when a new add-on charge is refused', async () => {
    const { adapter, stripe, inserts } = makeAdapter([addonRows(null)[0]]);
    stripe.addSubscriptionItem.mockRejectedValue({
      statusCode: 402,
      type: 'StripeCardError',
    });
    await expect(adapter.purchaseAddon(1, 'EXTRA_MEMBER', 1)).rejects.toThrow(
      STRIPE_CHARGE_REFUSED_MESSAGE,
    );
    expect(inserts).toHaveLength(0);
  });
});

/**
 * I2 — a status that reads as LIVE for a line item that is gone.
 *
 * `isLive` is a DENY-LIST and fails OPEN by design, so a status it has never
 * heard of reads as still billing. `removeAddon` wrote `removed`, which was
 * not in it, so a deleted Stripe line item went on counting as live: it fed
 * `billedQuantities`, and it was an eligible heir in `rehomeDefault`'s search,
 * which would let a removed add-on hold `is_default` and make an unbilled
 * account read as paying.
 */
describe('StripeAdapter.removeAddon', () => {
  const ROWS = [
    {
      id: 9,
      itemType: 'EXTRA_CHANNEL',
      providerItemId: 'si_addon',
      providerSubscriptionId: 'sub_1',
      provider: 'stripe',
      isDefault: false,
    },
  ];

  it('writes a status the live-check actually recognises as terminal', async () => {
    const { adapter, updates } = makeAdapter(ROWS);

    await adapter.removeAddon(1, 'EXTRA_CHANNEL');

    expect(updates).toHaveLength(1);
    // `canceled`, the vocabulary `endStripeProviderRows` already uses for the
    // same fact. One spelling per fact is what stops the next status drifting
    // out of the deny-list the same way.
    expect(updates[0].providerStatus).toBe('canceled');
  });

  it('leaves a removed add-on reading as NOT live', async () => {
    // The assertion that matters — the real predicate, not the string. A test
    // pinning only the literal passes for any spelling, including one the
    // deny-list has never heard of.
    const { adapter, updates } = makeAdapter(ROWS);

    await adapter.removeAddon(1, 'EXTRA_CHANNEL');

    expect(isLive({ ...ROWS[0], ...updates[0] } as never)).toBe(false);
  });
});

const STRIPE_CUSTOMER = {
  id: 'cus_9',
  object: 'customer',
  name: 'Acme Ltd',
  email: 'billing@acme.test',
  address: {
    line1: '1 Main St',
    line2: null,
    city: 'London',
    state: null,
    postal_code: 'N1 1AA',
    country: 'GB',
  },
  tax_ids: { object: 'list', data: [{ type: 'gb_vat', value: 'GB123' }] },
};

const STRIPE_DETAILS = {
  name: 'Acme Ltd',
  email: 'billing@acme.test',
  country: 'GB',
  address: {
    line1: '1 Main St',
    line2: null,
    city: 'London',
    state: null,
    postalCode: 'N1 1AA',
    country: 'GB',
  },
  taxId: 'GB123',
};

describe('StripeAdapter portal, invoices and billing profile', () => {
  const PROVIDER_ROWS = [
    {
      id: 1,
      itemType: 'BASE_PLAN',
      provider: 'stripe',
      isDefault: true,
      providerSubscriptionId: 'sub_1',
      providerItemId: 'si_1',
    },
  ];

  /**
   * A db whose every query chain resolves to the rows queued for the table it
   * was started from. `from(users)` is queried before `from(workspace)` by the
   * return-url lookup, so those two take a queue rather than a single answer.
   */
  function build(answers: {
    users?: Record<string, unknown>[];
    workspaces?: Record<string, unknown>[][];
    stripeCustomers?: Record<string, unknown>[];
    invoices?: Record<string, unknown>[];
    lines?: Record<string, unknown>[];
    methods?: Record<string, unknown>[];
    customer?: Record<string, unknown>;
    taxIds?: Array<{ id: string; type: string; value: string }>;
  }) {
    const workspaceQueue = [...(answers.workspaces ?? [])];
    const rowsFor = (table: unknown): Record<string, unknown>[] => {
      if (table === providerSubscriptions) return PROVIDER_ROWS;
      if (table === subscriptions)
        return [{ userId: 'user-1', planCode: 'PRO' }];
      if (table === users) return answers.users ?? [];
      if (table === workspace) return workspaceQueue.shift() ?? [];
      if (table === stripeCustomers) return answers.stripeCustomers ?? [];
      if (table === invoices) return answers.invoices ?? [];
      if (table === invoiceLineItems) return answers.lines ?? [];
      if (table === paymentMethods) return answers.methods ?? [];
      return [];
    };
    const chain = (rows: Record<string, unknown>[]) => {
      const c: Record<string, unknown> = {
        then: (resolve: (v: unknown) => unknown) => resolve(rows),
      };
      for (const m of ['innerJoin', 'where', 'orderBy', 'limit']) {
        c[m] = jest.fn(() => c);
      }
      return c;
    };
    const db = {
      select: jest.fn(() => ({
        from: jest.fn((table: unknown) => chain(rowsFor(table))),
      })),
    };
    const sessionsCreate = jest
      .fn()
      .mockResolvedValue({ url: 'https://stripe.test/portal/s1' });
    const customers = {
      retrieve: jest
        .fn()
        .mockResolvedValue(answers.customer ?? STRIPE_CUSTOMER),
      update: jest.fn().mockResolvedValue({}),
      listTaxIds: jest
        .fn()
        .mockResolvedValue({ data: answers.taxIds ?? [], has_more: false }),
      createTaxId: jest.fn().mockResolvedValue({ id: 'txi_new' }),
      deleteTaxId: jest.fn().mockResolvedValue({ deleted: true }),
    };
    const stripe = {
      getClient: jest.fn(() => ({
        billingPortal: { sessions: { create: sessionsCreate } },
        customers,
      })),
    };
    const catalogue = { planName: jest.fn().mockResolvedValue('Pro') };
    const links = new AppLinks({
      get: (k: string) =>
        k === 'FRONTEND_URL' ? 'https://app.test' : undefined,
    } as never);
    const adapter = new StripeAdapter(
      db as never,
      stripe as never,
      {} as never,
      catalogue as never,
      links,
    );
    return { adapter, sessionsCreate, customers };
  }

  describe('createPortalLink', () => {
    it('opens a portal session for the Stripe customer, returning to billing', async () => {
      const { adapter, sessionsCreate } = build({
        stripeCustomers: [{ id: 'cus_9' }],
        users: [{ id: 'ws-last' }],
      });

      const out = await adapter.createPortalLink(1, 'portal');

      expect(out).toEqual({ url: 'https://stripe.test/portal/s1' });
      expect(sessionsCreate).toHaveBeenCalledWith(
        {
          customer: 'cus_9',
          return_url: 'https://app.test/w/ws-last/settings/billing',
        },
        { timeout: 10_000 },
      );
    });

    it("bounds the Stripe call at 10 s, not Stripe's 80 s default", async () => {
      const { adapter, sessionsCreate } = build({
        stripeCustomers: [{ id: 'cus_9' }],
        users: [{ id: 'ws-last' }],
      });
      await adapter.createPortalLink(1, 'update_payment_method');
      expect(sessionsCreate.mock.calls[0][1]).toEqual({ timeout: 10_000 });
    });

    it('returns to the workspace the caller names, ahead of any lookup', async () => {
      const { adapter, sessionsCreate } = build({
        stripeCustomers: [{ id: 'cus_9' }],
        users: [{ id: 'ws-last' }],
      });

      await adapter.createPortalLink(1, 'portal', {
        workspaceId: 'ws-route',
      });

      expect(sessionsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          return_url: 'https://app.test/w/ws-route/settings/billing',
        }),
        { timeout: 10_000 },
      );
    });

    it('goes straight to the card form for update_payment_method', async () => {
      const { adapter, sessionsCreate } = build({
        stripeCustomers: [{ id: 'cus_9' }],
        users: [{ id: 'ws-last' }],
      });

      await adapter.createPortalLink(1, 'update_payment_method');

      expect(sessionsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          customer: 'cus_9',
          flow_data: { type: 'payment_method_update' },
        }),
        { timeout: 10_000 },
      );
    });

    it('returns to the first owned workspace when none was last opened', async () => {
      const { adapter, sessionsCreate } = build({
        stripeCustomers: [{ id: 'cus_9' }],
        users: [],
        workspaces: [[{ id: 'ws-owned' }]],
      });

      await adapter.createPortalLink(1, 'portal');

      expect(sessionsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          return_url: 'https://app.test/w/ws-owned/settings/billing',
        }),
        { timeout: 10_000 },
      );
    });

    it('returns to the app root when the person has no workspace at all', async () => {
      const { adapter, sessionsCreate } = build({
        stripeCustomers: [{ id: 'cus_9' }],
      });

      await adapter.createPortalLink(1, 'portal');

      expect(sessionsCreate).toHaveBeenCalledWith(
        expect.objectContaining({ return_url: 'https://app.test/' }),
        { timeout: 10_000 },
      );
    });

    it('refuses, without calling Stripe, when there is no Stripe customer', async () => {
      const { adapter, sessionsCreate } = build({});
      await expect(adapter.createPortalLink(1, 'portal')).rejects.toThrow(
        /no Stripe customer/,
      );
      expect(sessionsCreate).not.toHaveBeenCalled();
    });
  });

  describe('listInvoices', () => {
    const row = (over: Record<string, unknown>) => ({
      id: 1,
      stripeInvoiceId: 'in_1',
      totalCents: 1900,
      currency: 'usd',
      status: 'paid',
      paidAt: new Date('2026-11-02T00:00:00Z'),
      createdAt: new Date('2026-11-01T00:00:00Z'),
      invoicePdfUrl: 'https://stripe.test/in_1.pdf',
      hostedInvoiceUrl: 'https://stripe.test/in_1',
      ...over,
    });

    it('maps the mirror row, taking the description from its first line item', async () => {
      const { adapter } = build({
        invoices: [row({})],
        lines: [
          {
            invoiceId: 1,
            description: '1 x Pro (at $19.00 / month)',
            totalCents: 1900,
          },
          { invoiceId: 1, description: 'Tax', totalCents: 0 },
        ],
      });

      await expect(adapter.listInvoices(1, 10)).resolves.toEqual([
        {
          id: 'in_1',
          date: '2026-11-02T00:00:00.000Z',
          description: '1 x Pro (at $19.00 / month)',
          amountCents: 1900,
          currency: 'USD',
          status: 'paid',
          downloadUrl: 'https://stripe.test/in_1.pdf',
        },
      ]);
    });

    // Sandbox E2E: an upgrade's invoice listed as "Unused time on Schedura
    // Basic…", the CREDIT line Stripe puts first, beside a $17 charge.
    it('names an upgrade invoice by the line that was charged, not the credit', async () => {
      const { adapter } = build({
        invoices: [row({ totalCents: 1700 })],
        lines: [
          {
            invoiceId: 1,
            description: 'Unused time on Schedura Basic after 9 Dec 2026',
            totalCents: -1200,
          },
          {
            invoiceId: 1,
            description: 'Remaining time on Schedura Pro after 9 Dec 2026',
            totalCents: 2900,
          },
        ],
      });

      const [out] = await adapter.listInvoices(1, 10);

      expect(out.description).toBe(
        'Remaining time on Schedura Pro after 9 Dec 2026',
      );
    });

    it('keeps the first of equal lines', async () => {
      const { adapter } = build({
        invoices: [row({})],
        lines: [
          { invoiceId: 1, description: 'Pro', totalCents: 500 },
          { invoiceId: 1, description: 'Extra seat', totalCents: 500 },
        ],
      });

      const [out] = await adapter.listInvoices(1, 10);

      expect(out.description).toBe('Pro');
    });

    it('falls back to the plan name and the hosted page', async () => {
      const { adapter } = build({
        invoices: [row({ invoicePdfUrl: null, paidAt: null })],
      });

      const [out] = await adapter.listInvoices(1, 10);

      expect(out.description).toBe('Pro plan');
      expect(out.downloadUrl).toBe('https://stripe.test/in_1');
      expect(out.date).toBe('2026-11-01T00:00:00.000Z');
    });

    it('maps Stripe statuses into ours', async () => {
      const { adapter } = build({
        invoices: [
          row({ id: 1, stripeInvoiceId: 'a', status: 'void' }),
          row({ id: 2, stripeInvoiceId: 'b', status: 'uncollectible' }),
          row({ id: 3, stripeInvoiceId: 'c', status: 'open' }),
          row({ id: 4, stripeInvoiceId: 'd', status: 'draft' }),
        ],
      });

      const out = await adapter.listInvoices(1, 10);

      expect(out.map((i) => i.status)).toEqual([
        'void',
        'failed',
        'pending',
        'pending',
      ]);
    });

    it('returns an empty list without reading line items', async () => {
      const { adapter } = build({});
      await expect(adapter.listInvoices(1, 10)).resolves.toEqual([]);
    });
  });

  describe('getBillingProfile', () => {
    it('maps the default card and the Stripe customer details', async () => {
      const { adapter, customers } = build({
        stripeCustomers: [{ id: 'cus_9' }],
        methods: [{ cardBrand: 'visa', cardLast4: '4242' }],
      });

      await expect(adapter.getBillingProfile(1)).resolves.toEqual({
        card: { brand: 'visa', last4: '4242' },
        billingDetails: STRIPE_DETAILS,
      });
      expect(customers.retrieve).toHaveBeenCalledWith(
        'cus_9',
        { expand: ['tax_ids'] },
        { timeout: 10_000 },
      );
    });

    it('has no card when none is mirrored', async () => {
      const { adapter } = build({ stripeCustomers: [{ id: 'cus_9' }] });
      await expect(adapter.getBillingProfile(1)).resolves.toMatchObject({
        card: null,
      });
    });

    it('has no details for a customer deleted at Stripe', async () => {
      const { adapter } = build({
        stripeCustomers: [{ id: 'cus_9' }],
        customer: { id: 'cus_9', object: 'customer', deleted: true },
      });
      await expect(adapter.getBillingProfile(1)).resolves.toEqual({
        card: null,
        billingDetails: null,
      });
    });

    it('has no card or details, and calls nothing, without a Stripe customer', async () => {
      const { adapter, customers } = build({});
      await expect(adapter.getBillingProfile(1)).resolves.toEqual({
        card: null,
        billingDetails: null,
      });
      expect(customers.retrieve).not.toHaveBeenCalled();
    });
  });

  describe('updateBillingDetails', () => {
    const DETAILS = {
      name: 'Acme GmbH',
      address: {
        line1: 'Hauptstr. 1',
        line2: null,
        city: 'Berlin',
        state: null,
        postalCode: '10115',
        country: 'DE',
      },
      taxId: 'DE123456789',
    };

    it('saves the name and address on the Stripe customer', async () => {
      const { adapter, customers } = build({
        stripeCustomers: [{ id: 'cus_9' }],
      });

      await adapter.updateBillingDetails(1, DETAILS);

      expect(customers.update).toHaveBeenCalledWith(
        'cus_9',
        {
          name: 'Acme GmbH',
          address: {
            line1: 'Hauptstr. 1',
            line2: '',
            city: 'Berlin',
            state: '',
            postal_code: '10115',
            country: 'DE',
          },
        },
        { timeout: 10_000 },
      );
    });

    it("adds the tax ID with the country's type, then drops the old one", async () => {
      const { adapter, customers } = build({
        stripeCustomers: [{ id: 'cus_9' }],
        taxIds: [{ id: 'txi_old', type: 'gb_vat', value: 'GB123' }],
      });
      const order: string[] = [];
      customers.createTaxId.mockImplementation(() => {
        order.push('create');
        return Promise.resolve({ id: 'txi_new' });
      });
      customers.deleteTaxId.mockImplementation(() => {
        order.push('delete');
        return Promise.resolve({ deleted: true });
      });

      await adapter.updateBillingDetails(1, DETAILS);

      expect(customers.createTaxId).toHaveBeenCalledWith(
        'cus_9',
        { type: 'eu_vat', value: 'DE123456789' },
        { timeout: 10_000 },
      );
      expect(customers.deleteTaxId).toHaveBeenCalledWith(
        'cus_9',
        'txi_old',
        undefined,
        { timeout: 10_000 },
      );
      // A refused new ID must never have cost the customer the old one.
      expect(order).toEqual(['create', 'delete']);
    });

    it('keeps an unchanged tax ID without touching it', async () => {
      const { adapter, customers } = build({
        stripeCustomers: [{ id: 'cus_9' }],
        taxIds: [{ id: 'txi_1', type: 'eu_vat', value: 'DE123456789' }],
      });

      await adapter.updateBillingDetails(1, DETAILS);

      expect(customers.createTaxId).not.toHaveBeenCalled();
      expect(customers.deleteTaxId).not.toHaveBeenCalled();
    });

    it('removes every tax ID when it is cleared', async () => {
      const { adapter, customers } = build({
        stripeCustomers: [{ id: 'cus_9' }],
        taxIds: [
          { id: 'txi_1', type: 'eu_vat', value: 'DE1' },
          { id: 'txi_2', type: 'eu_vat', value: 'DE2' },
        ],
      });

      await adapter.updateBillingDetails(1, { ...DETAILS, taxId: null });

      expect(customers.createTaxId).not.toHaveBeenCalled();
      expect(customers.deleteTaxId.mock.calls.map((c) => c[1])).toEqual([
        'txi_1',
        'txi_2',
      ]);
    });

    it('refuses a tax ID for a country it has no type for, saving nothing', async () => {
      const { adapter, customers } = build({
        stripeCustomers: [{ id: 'cus_9' }],
      });

      const err = await adapter
        .updateBillingDetails(1, {
          ...DETAILS,
          address: { ...DETAILS.address, country: 'PK' },
        })
        .catch((e: unknown) => e);

      expect(err).toMatchObject({ field: 'taxId' });
      expect(customers.update).not.toHaveBeenCalled();
    });

    it('pins a tax ID Stripe refuses to the tax ID field', async () => {
      const Stripe = jest.requireActual<typeof import('stripe')>('stripe');
      const { adapter, customers } = build({
        stripeCustomers: [{ id: 'cus_9' }],
        taxIds: [{ id: 'txi_old', type: 'gb_vat', value: 'GB123' }],
      });
      customers.createTaxId.mockRejectedValue(
        new Stripe.default.errors.StripeInvalidRequestError({
          type: 'invalid_request_error',
          code: 'tax_id_invalid',
          message: 'Invalid value for eu_vat.',
        } as never),
      );

      await expect(
        adapter.updateBillingDetails(1, DETAILS),
      ).rejects.toMatchObject({ field: 'taxId' });
      expect(customers.deleteTaxId).not.toHaveBeenCalled();
    });

    it('refuses, without calling Stripe, when there is no Stripe customer', async () => {
      const { adapter, customers } = build({});
      await expect(adapter.updateBillingDetails(1, DETAILS)).rejects.toThrow(
        /no Stripe customer/,
      );
      expect(customers.update).not.toHaveBeenCalled();
    });
  });
});
