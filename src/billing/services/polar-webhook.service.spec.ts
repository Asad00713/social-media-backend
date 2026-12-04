/**
 * Polar webhooks.
 *
 * Shaped on `paddle-webhook.service.spec.ts`, and the behaviours asserted are
 * Lemon Squeezy's: Polar carries ONE PRODUCT PER SUBSCRIPTION, so an add-on is
 * its own Polar subscription against its own `provider_subscriptions` row, and
 * there is no items array to diff. Every test therefore asserts on the
 * RESULTING STATE of both tables rather than on a function having been called —
 * ts-jest runs transpile-only, so a type-level assertion would be vacuous at
 * runtime and every assertion below is on a runtime value.
 *
 * The one thing this file exists to pin above all others: **`canceled` is not
 * the end; `revoked` is.** `subscription.canceled` arrives with the status
 * STILL `active` and `cancel_at_period_end: true`, and the customer keeps
 * access to `current_period_end`. Treating it as terminal is the classic Polar
 * integration bug and would drop a paying customer to FREE with weeks left.
 *
 * The fake database is the shared, table-aware one from `testing/fake-db.ts`: a
 * positional queue would be table-blind, and a write/read mismatch is the exact
 * class of bug these tests exist to catch.
 *
 * `polar-status.util.spec.ts` and `polar-signature.util.spec.ts` already cover
 * those helpers exhaustively. Nothing here re-tests them; what is asserted is
 * the SERVICE's use of them — which status it hands them, and what it does with
 * the answer.
 */

/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */

import * as crypto from 'crypto';
import { makeFakeDb, type Row } from './testing/fake-db';

const { store, db: mockDb } = makeFakeDb();
jest.mock('../../drizzle/db', () => ({ db: mockDb }));

import { PolarWebhookService } from './polar-webhook.service';
import { isLive } from './provider-subscription.util';
import {
  POLAR_WEBHOOK_SECRET_ENV,
  polarHmacKeys,
  polarSignedPayload,
} from '../providers/polar-signature.util';

const POLAR_SUB = 'polar_sub_01';
const POLAR_ADDON_SUB = 'polar_sub_addon_02';
const PRODUCT_BASE = 'prod_base_pro';
const PRODUCT_CHANNEL = 'prod_extra_channel';
const PRODUCT_MEMBER = 'prod_extra_member';
const PRODUCT_TOKENS = 'prod_extra_ai_tokens';
const PRODUCT_WORKSPACE = 'prod_extra_workspace';

/**
 * A fixed "now" for the one assertion that needs a clock.
 *
 * `isLive` compares `endsAt` against `Date.now()` for a `cancelled` row, and
 * the service stamps `updatedAt`/`canceledAt` with `new Date()`. A spec that
 * hard-codes a wall-clock date rots the moment it passes; so where a clock
 * matters it is PINNED with fake timers rather than written as a literal.
 */
const PINNED_NOW = new Date('2027-03-01T12:00:00.000Z');
/** Comfortably after `PINNED_NOW`, so a period end is genuinely in the future. */
const PERIOD_END = '2027-03-25T00:00:00.000Z';

interface Harness {
  service: PolarWebhookService;
  limits: {
    applyLimitsToAllWorkspaces: jest.Mock;
    getAddonQuantities: jest.Mock;
  };
  alerts: { paymentFailed: jest.Mock; paymentSucceeded: jest.Mock };
  polarAdapter: { cancelAddonsAtProvider: jest.Mock };
  emails: {
    paymentFailed: jest.Mock;
    planName: jest.Mock;
    planChanged: jest.Mock;
  };
  /**
   * The order load-bearing steps actually ran in, for the revoke sequence.
   *
   * On termination the service must run `revokeBasePlan` → `rehomeDefault` →
   * `emailPlanEnded`, and the first two are ordered for a reason that only an
   * ORDER assertion can catch: the sweep marks every sibling Polar row dead, so
   * running `rehomeDefault` first would hand `is_default` to a row this same
   * call is about to kill. Each step is observed through a mock or a db write it
   * alone makes, and pushes its name here.
   */
  steps: string[];
}

function seed(tables: Record<string, Row[]>): Harness {
  store.reset(tables);
  const steps: string[] = [];

  const limits = {
    // `revokeBasePlan`'s first call, and `applyPurchasedPlan`'s only one. The
    // plan code tells the two apart: 'FREE' is the revoke sweep.
    applyLimitsToAllWorkspaces: jest
      .fn()
      .mockImplementation((_userId: string, planCode: string) => {
        steps.push(planCode === 'FREE' ? 'revoke' : `apply:${planCode}`);
        return Promise.resolve(undefined);
      }),
    // Derived from the FAKE TABLE, not a hardcoded zero.
    //
    // The real `getAddonQuantities` folds `subscription_items` into these
    // numbers, so a mock that always answers zero cannot tell a service that
    // writes the bookkeeping row from one that does not — the exact
    // distinction that the add-on grant exists to make. Reading the table
    // keeps the assertion about the SERVICE's writes rather than about the
    // mock's configuration.
    getAddonQuantities: jest.fn().mockImplementation((subId: number) => {
      const quantities = {
        extraChannels: 0,
        extraMembers: 0,
        extraWorkspaces: 0,
        extraAiTokens: 0,
      };
      const perUnit: Record<string, number> = { EXTRA_AI_TOKENS: 5000 };
      const byType: Record<string, keyof typeof quantities> = {
        EXTRA_CHANNEL: 'extraChannels',
        EXTRA_MEMBER: 'extraMembers',
        EXTRA_WORKSPACE: 'extraWorkspaces',
        EXTRA_AI_TOKENS: 'extraAiTokens',
      };
      for (const item of store.rowsOf('subscription_items')) {
        if (item.subscriptionId !== subId) continue;
        const key = byType[item.itemType as string];
        if (!key) continue;
        quantities[key] +=
          (item.quantity as number) * (perUnit[item.itemType as string] ?? 1);
      }
      return Promise.resolve(quantities);
    }),
  };
  const alerts = {
    paymentFailed: jest.fn().mockResolvedValue(true),
    paymentSucceeded: jest.fn().mockResolvedValue(true),
  };
  const emails = {
    paymentFailed: jest.fn().mockResolvedValue(undefined),
    planName: jest.fn().mockResolvedValue('Pro'),
    planChanged: jest.fn().mockImplementation(() => {
      steps.push('email');
      return Promise.resolve(undefined);
    }),
  };

  // The Polar adapter, as a spy. Only `cancelAddonsAtProvider` is reachable
  // from the webhook, and it is pushed onto `steps` so a test can assert it
  // runs BEFORE the local revoke rather than after — the ordering is what
  // keeps a crash mid-way visible to reconciliation.
  const polarAdapter = {
    cancelAddonsAtProvider: jest.fn().mockImplementation(() => {
      steps.push('cancel-addons-at-provider');
      return Promise.resolve(undefined);
    }),
  };

  const service = new PolarWebhookService(
    limits as never,
    alerts as never,
    emails as never,
    polarAdapter as never,
  );
  return { service, limits, alerts, emails, steps, polarAdapter };
}

/** An account already billing through Polar, on a paid plan. */
// The return type is STATED rather than inferred. From object literals TS
// infers only the columns a fixture happens to set, so a test that writes a
// column the service owns (`trialEnd`) would not typecheck against the
// fixture it seeded — and `seed()` already takes `Record<string, Row[]>`.
function payingAccount(extra: Partial<Row> = {}): Record<string, Row[]> {
  return {
    subscriptions: [
      {
        id: 42,
        userId: 'user-1',
        planCode: 'PRO',
        status: 'active',
        cancelAtPeriodEnd: false,
      },
    ],
    provider_subscriptions: [
      {
        id: 1,
        subscriptionId: 42,
        provider: 'polar',
        itemType: 'BASE_PLAN',
        providerSubscriptionId: POLAR_SUB,
        providerPriceId: PRODUCT_BASE,
        providerQuantity: 1,
        providerStatus: 'active',
        isDefault: true,
        endsAt: null,
        ...extra,
      },
    ],
    subscription_items: [],
    workspace: [],
    workspace_usage: [],
  };
}

/** A fresh signup: on FREE, no provider row yet. */
function freshSignup(plans: Row[] = [{ code: 'BASIC' }, { code: 'PRO' }]) {
  return {
    subscriptions: [
      { id: 42, userId: 'user-1', planCode: 'FREE', status: 'active' },
    ],
    provider_subscriptions: [],
    subscription_items: [],
    workspace: [],
    workspace_usage: [],
    plans,
  };
}

/**
 * A Polar webhook envelope.
 *
 * Four fields, and `data` IS the entity — the same schema as the REST GET.
 * `cancel_at_period_end` is REQUIRED in Polar's schema, so it is always
 * present here rather than left off; `product_id` is SINGULAR, because a Polar
 * subscription carries exactly one product.
 */
function subEvent(
  status: string,
  opts: {
    id?: string;
    productId?: string;
    cancelAtPeriodEnd?: boolean;
    currentPeriodEnd?: string | null;
    currentPeriodStart?: string | null;
    endsAt?: string | null;
    endedAt?: string | null;
    canceledAt?: string | null;
    trialEnd?: string | null;
    metadata?: Record<string, unknown> | null;
    amount?: number;
    currency?: string;
    units?: number | null;
    /**
     * `customer.external_id` — the id Polar holds for the account in OUR
     * system. `undefined` means "the usual case": it agrees with the
     * metadata's `user_id`. `null` means Polar reports none.
     */
    externalId?: string | null;
  } = {},
) {
  return {
    type: 'ignored-by-caller',
    timestamp: PINNED_NOW.toISOString(),
    api_version: '2026-10',
    data: {
      id: opts.id ?? POLAR_SUB,
      status,
      product_id: opts.productId ?? PRODUCT_BASE,
      customer_id: 'polar_cus_1',
      amount: opts.amount ?? 2900,
      currency: opts.currency ?? 'USD',
      current_period_end:
        opts.currentPeriodEnd === undefined
          ? PERIOD_END
          : opts.currentPeriodEnd,
      current_period_start:
        opts.currentPeriodStart === undefined ? null : opts.currentPeriodStart,
      cancel_at_period_end: opts.cancelAtPeriodEnd ?? false,
      canceled_at: opts.canceledAt ?? null,
      ends_at: opts.endsAt ?? null,
      ended_at: opts.endedAt ?? null,
      trial_end: opts.trialEnd ?? null,
      metadata: opts.metadata ?? null,
      units: opts.units === undefined ? null : opts.units,
      // Polar nests the customer on every subscription event, and
      // `external_id` is the id WE gave it through `external_customer_id`.
      // Unlike metadata it cannot be set by whoever opened the checkout, and
      // Polar's spec says "Once set, it can't be updated."
      customer: {
        id: 'polar_cus_1',
        email: 'rehman@example.com',
        external_id:
          opts.externalId === undefined
            ? ((opts.metadata?.['user_id'] as string | undefined) ?? 'user-1')
            : opts.externalId,
      },
    },
  };
}

/** An ORDER envelope. `data.id` is the ORDER's id, not the subscription's. */
function orderEvent(
  opts: {
    orderId?: string;
    subscriptionId?: string | null;
    totalAmount?: number | null;
    status?: string;
  } = {},
) {
  return {
    type: 'ignored-by-caller',
    data: {
      id: opts.orderId ?? 'polar_order_7',
      status: opts.status ?? 'paid',
      paid: true,
      created_at: PINNED_NOW.toISOString(),
      currency: 'USD',
      total_amount: opts.totalAmount === undefined ? 2900 : opts.totalAmount,
      subscription_id:
        opts.subscriptionId === undefined ? POLAR_SUB : opts.subscriptionId,
      customer_id: 'polar_cus_1',
    },
  };
}

const providerRows = () => store.rowsOf('provider_subscriptions');
const baseRow = () =>
  providerRows().find((r) => r.itemType === 'BASE_PLAN') as Row;
const addonRow = () =>
  providerRows().find((r) => r.itemType === 'EXTRA_CHANNEL') as Row;
// `as Row` for the same reason `baseRow` and `addonRow` above carry it: the
// fake store's rows are built from object literals, so TS infers only the
// fields a given fixture happens to set and a later assertion on a column the
// SERVICE wrote (`trialEnd`) would not typecheck.
const subRow = () => store.rowsOf('subscriptions')[0];

/**
 * THE account-level invariant, stated once.
 *
 * Lifted from the Lemon Squeezy spec, where a defect walked straight through a
 * test that asserted only the field it had CHANGED. The rule is not "the row I
 * touched changed" but:
 *
 *   an account with anything live holds EXACTLY ONE `is_default` row,
 *   an account with nothing live holds ZERO.
 *
 * Both halves fail in opposite directions. Zero on a live account is the
 * double-billing path — `pickDefaultProvider` returns null, so `hasLiveBasePlan`
 * answers FALSE for a paying customer and `plan-change.service.ts` opens a
 * SECOND subscription. Two on any account is a 23505 on
 * `provider_subscriptions_one_default_idx`, raised mid-webhook after the money
 * is taken, against a state that can never converge because Polar retries into
 * the same violation.
 *
 * `isLive` is the REAL util rather than a hand-rolled "status !== expired", so
 * this cannot drift from the definition `hasLiveBasePlan` actually reads.
 */
function expectDefaultInvariant(): void {
  const rows = providerRows();
  const defaults = rows.filter((r) => r.isDefault === true);
  expect(defaults.length).toBeLessThanOrEqual(1);

  const live = rows.filter((r) => isLive(r as never));
  if (live.length > 0) {
    expect(defaults).toHaveLength(1);
    // The flag must sit on a row that is actually live: parking it on a dead
    // row satisfies "exactly one" while still reading as unbilled, because
    // `findItem` scopes to the default and `isLive` then rejects it.
    expect(isLive(defaults[0] as never)).toBe(true);
  } else {
    expect(defaults).toHaveLength(0);
  }
}

// =========================================================== signature

describe('PolarWebhookService.verifySignature', () => {
  const OLD = process.env[POLAR_WEBHOOK_SECRET_ENV];
  const SECRET = 'whsec_polar_test_secret';

  afterEach(() => {
    if (OLD === undefined) delete process.env[POLAR_WEBHOOK_SECRET_ENV];
    else process.env[POLAR_WEBHOOK_SECRET_ENV] = OLD;
  });

  /** Standard Webhooks: three headers, and the body is signed with all three. */
  function signedHeaders(raw: Buffer, secret: string, id = 'msg_1') {
    const timestamp = Math.floor(Date.now() / 1000);
    const key = polarHmacKeys(secret)[0];
    const digest = crypto
      .createHmac('sha256', key)
      .update(polarSignedPayload(id, timestamp, raw))
      .digest('base64');
    return {
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': `v1,${digest}`,
    };
  }

  it('accepts a correctly signed body, reading the WHOLE header bag', () => {
    // Three headers are needed, not one: the signed string is
    // `${id}.${timestamp}.${rawBody}`. A method that took only the signature
    // string — the shape Paddle and Lemon Squeezy use — could not verify a
    // Polar delivery at all, so the signature taking a bag is load-bearing.
    process.env[POLAR_WEBHOOK_SECRET_ENV] = SECRET;
    const { service } = seed(payingAccount());
    const raw = Buffer.from('{"type":"subscription.active"}');

    expect(service.verifySignature(raw, signedHeaders(raw, SECRET))).toBe(true);
  });

  it('rejects when the secret is not configured, and says so loudly', () => {
    // An unsigned, publicly reachable endpoint that mutates billing state is
    // worse than a dropped webhook Polar will retry. Asserting only `false`
    // here would be vacuous — a forged signature returns `false` too — so the
    // assertion is on the GUARD's own observable effect, the error only the
    // `no-secret` branch logs.
    delete process.env[POLAR_WEBHOOK_SECRET_ENV];
    const { service } = seed(payingAccount());
    const raw = Buffer.from('{}');
    const logged = jest
      .spyOn(
        (service as never as { logger: { error: () => void } }).logger,
        'error',
      )
      .mockImplementation(() => undefined);

    expect(service.verifySignature(raw, signedHeaders(raw, SECRET))).toBe(
      false,
    );
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining(`${POLAR_WEBHOOK_SECRET_ENV} is not set`),
    );
    logged.mockRestore();
  });

  it('rejects an EMPTY secret, which would otherwise fail OPEN', () => {
    // The shape an unset deployment variable really takes. `''` is falsy, so
    // the util's `no-secret` branch must catch it — without that guard an
    // attacker who knows the secret is empty can sign their own body and drive
    // billing state.
    process.env[POLAR_WEBHOOK_SECRET_ENV] = '';
    const { service } = seed(payingAccount());
    const raw = Buffer.from('{}');
    expect(service.verifySignature(raw, signedHeaders(raw, ''))).toBe(false);
  });

  it('rejects a forged signature and a tampered body', () => {
    process.env[POLAR_WEBHOOK_SECRET_ENV] = SECRET;
    const { service } = seed(payingAccount());
    const raw = Buffer.from('{"a":1}');

    // Signed with another secret.
    expect(
      service.verifySignature(raw, signedHeaders(raw, 'whsec_other')),
    ).toBe(false);
    // Correct signature, changed body.
    expect(
      service.verifySignature(
        Buffer.from('{"a":2}'),
        signedHeaders(raw, SECRET),
      ),
    ).toBe(false);
  });

  it('rejects a delivery missing the Standard Webhooks headers, without throwing', () => {
    // A malformed delivery must be a quiet `false`, not a 500: ten consecutive
    // failed events DISABLE the endpoint at Polar.
    process.env[POLAR_WEBHOOK_SECRET_ENV] = SECRET;
    const { service } = seed(payingAccount());
    const raw = Buffer.from('{}');
    const full = signedHeaders(raw, SECRET);

    expect(service.verifySignature(raw, {})).toBe(false);
    // Each header removed in turn — all three are required.
    for (const drop of Object.keys(full)) {
      const partial = { ...full } as Record<string, string | undefined>;
      delete partial[drop];
      expect(service.verifySignature(raw, partial)).toBe(false);
    }
  });

  it('verifies the RAW bytes, not a re-serialised body', () => {
    // `JSON.parse` then `JSON.stringify` reorders keys and drops whitespace, so
    // a route verifying a re-serialised body would reject every genuine
    // webhook. The signature only survives if the raw buffer reaches here.
    process.env[POLAR_WEBHOOK_SECRET_ENV] = SECRET;
    const { service } = seed(payingAccount());
    const rawText = '{ "b":2,\n  "a":1 }';
    const raw = Buffer.from(rawText);
    const reserialised = Buffer.from(JSON.stringify(JSON.parse(rawText)));
    expect(reserialised.toString()).not.toBe(rawText);

    const headers = signedHeaders(raw, SECRET);
    expect(service.verifySignature(raw, headers)).toBe(true);
    expect(service.verifySignature(reserialised, headers)).toBe(false);
  });
});

// ================================================= creating events

describe('PolarWebhookService: creating a provider row', () => {
  it('attaches a new subscription to the account named in METADATA', async () => {
    // `createCheckout` writes no provider row — there is no subscription id
    // until Polar makes one — so this event is where the first row appears.
    // The account comes from metadata Polar copies off the checkout; nothing is
    // inferred from the email, because two accounts can share one and billing
    // the wrong one is not recoverable by a later event.
    const { service } = seed(freshSignup());

    await service.handleEvent(
      'subscription.created',
      subEvent('incomplete', {
        metadata: { user_id: 'user-1', plan_code: 'BASIC' },
      }),
    );

    expect(providerRows()).toHaveLength(1);
    expect(providerRows()[0]).toMatchObject({
      subscriptionId: 42,
      provider: 'polar',
      itemType: 'BASE_PLAN',
      providerSubscriptionId: POLAR_SUB,
      providerCustomerId: 'polar_cus_1',
      // SINGULAR `product_id`, not an items array: one product per Polar
      // subscription is the whole shape of this provider.
      providerPriceId: PRODUCT_BASE,
      // THE base plan carries the flag: it names the provider billing the
      // account, and every liveness read funnels through it.
      isDefault: true,
    });
    expectDefaultInvariant();
  });

  it('creates the row on subscription.ACTIVE too, not only on created', async () => {
    // `mayCreate` is `created` OR `active`, and that is not belt-and-braces.
    // Polar delivers OUT OF ORDER, so `active` can legitimately arrive first.
    // Dropping `active` from `mayCreate` would leave a PAID subscription with
    // no provider row at all — the account reads as unbilled, every later event
    // finds nothing to update, and the customer is charged for nothing.
    const { service } = seed(freshSignup());

    await service.handleEvent(
      'subscription.active',
      subEvent('active', {
        metadata: { user_id: 'user-1', plan_code: 'BASIC' },
      }),
    );

    expect(providerRows()).toHaveLength(1);
    expect(providerRows()[0]).toMatchObject({
      providerSubscriptionId: POLAR_SUB,
      isDefault: true,
    });
    // And the plan landed, which is the half that actually costs money.
    expect(subRow().planCode).toBe('BASIC');
  });

  it('creates the row for a checkout still INCOMPLETE, because created fires before payment', async () => {
    // Polar fires `subscription.created` while the subscription is still
    // `incomplete` — the checkout is in flight and not yet paid. The row must
    // exist so the `active` that follows has something to find; `incomplete` is
    // not terminal, so nothing here is dead on arrival.
    const { service } = seed(freshSignup());

    await service.handleEvent(
      'subscription.created',
      subEvent('incomplete', { metadata: { user_id: 'user-1' } }),
    );

    expect(providerRows()).toHaveLength(1);
    expect(providerRows()[0].providerStatus).toBe('incomplete');
    expect(isLive(providerRows()[0] as never)).toBe(true);
  });

  /**
   * A paid->paid downgrade is recorded by `plan-change.service.ts` for EVERY
   * provider and then has to be APPLIED when the period rolls over. That apply
   * step lived as a private method on the Stripe-only `WebhookService`, so on
   * Polar (and Lemon Squeezy, and Paddle) the schedule was written and nothing
   * ever acted on it: the provider began billing BASIC while
   * `subscriptions.planCode` kept saying PRO, and `workspace_usage` kept PRO's
   * limits — forever, because `scheduledPlanCode` is only cleared on the
   * terminal path.
   *
   * The renewal event is the trigger: its `current_period_start` is at or past
   * `scheduledChangeAt`, which is what tells the apply step the period has
   * actually turned over.
   */
  it('applies a scheduled downgrade when the renewal event rolls the period over', async () => {
    const tables = payingAccount();
    tables.subscriptions = [
      {
        id: 42,
        userId: 'user-1',
        planCode: 'PRO',
        status: 'active',
        cancelAtPeriodEnd: false,
        scheduledPlanCode: 'BASIC',
        scheduledChangeAt: new Date('2027-03-01T00:00:00.000Z'),
      },
    ];
    tables.plans = [{ code: 'BASIC' }, { code: 'PRO' }];
    const { service, limits } = seed(tables);

    await service.handleEvent(
      'subscription.updated',
      subEvent('active', {
        currentPeriodStart: '2027-03-01T00:00:00.000Z',
        currentPeriodEnd: '2027-04-01T00:00:00.000Z',
      }),
    );

    const sub = subRow();
    expect(sub.planCode).toBe('BASIC');
    // Cleared, so the next renewal does not apply it a second time.
    expect(sub.scheduledPlanCode).toBeNull();
    expect(sub.scheduledChangeAt).toBeNull();

    // The plan column alone is half the job: `workspace_usage` CACHES the
    // limits, so without this the account reads as BASIC and still behaves
    // as PRO.
    expect(limits.applyLimitsToAllWorkspaces).toHaveBeenCalledWith(
      'user-1',
      'BASIC',
      {
        extraChannels: 0,
        extraMembers: 0,
        extraWorkspaces: 0,
        extraAiTokens: 0,
      },
    );
  });

  it('leaves a scheduled downgrade alone until the period actually turns over', async () => {
    // The immediate price-swap `subscription.updated` carries the OLD period
    // start. Applying on that event would drop the customer to BASIC limits
    // mid-period, after they paid for PRO.
    const tables = payingAccount();
    tables.subscriptions = [
      {
        id: 42,
        userId: 'user-1',
        planCode: 'PRO',
        status: 'active',
        cancelAtPeriodEnd: false,
        scheduledPlanCode: 'BASIC',
        scheduledChangeAt: new Date('2027-03-25T00:00:00.000Z'),
      },
    ];
    tables.plans = [{ code: 'BASIC' }, { code: 'PRO' }];
    const { service, limits } = seed(tables);

    await service.handleEvent(
      'subscription.updated',
      subEvent('active', {
        currentPeriodStart: '2027-02-25T00:00:00.000Z',
        currentPeriodEnd: '2027-03-25T00:00:00.000Z',
      }),
    );

    const sub = subRow();
    expect(sub.planCode).toBe('PRO');
    expect(sub.scheduledPlanCode).toBe('BASIC');
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
  });

  it('does not apply a scheduled downgrade to FREE, which cancellation owns', async () => {
    // `downgradeToFree` schedules 'FREE' and the provider sends a
    // cancellation at period end. That terminal path revokes the add-ons too,
    // so applying FREE here as an ordinary plan flip would grant the account
    // FREE limits while leaving purchased capacity behind.
    const tables = payingAccount();
    tables.subscriptions = [
      {
        id: 42,
        userId: 'user-1',
        planCode: 'PRO',
        status: 'active',
        cancelAtPeriodEnd: false,
        scheduledPlanCode: 'FREE',
        scheduledChangeAt: new Date('2027-03-01T00:00:00.000Z'),
      },
    ];
    tables.plans = [{ code: 'BASIC' }, { code: 'PRO' }];
    const { service, limits } = seed(tables);

    await service.handleEvent(
      'subscription.updated',
      subEvent('active', {
        currentPeriodStart: '2027-03-01T00:00:00.000Z',
        currentPeriodEnd: '2027-04-01T00:00:00.000Z',
      }),
    );

    const sub = subRow();
    expect(sub.planCode).toBe('PRO');
    expect(sub.scheduledPlanCode).toBe('FREE');
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
  });

  /**
   * The quantity Polar actually bills, recorded from Polar's own payload.
   *
   * `changeAddonQuantity` is the only other writer, and on a DECREASE it
   * cannot be trusted as the truth: verified against the sandbox API, a PATCH
   * with `proration_behavior: 'next_period'` leaves the live `units` alone and
   * records the cut as `pending_update.units`, to apply at the period end. So
   * the adapter's optimistic write claims a quantity Polar is not billing for
   * yet, and `providerQuantity` is what the adapter reads NEXT time to decide
   * whether a change is a raise or a cut — a stale low number makes the next
   * raise bill as a cut, which bills nothing at all.
   *
   * Reading it here is the fix: every non-terminal lifecycle event carries the
   * live figure, so the provider's own number wins over our guess.
   */
  it('records the unit count Polar reports, which is what it actually bills', async () => {
    const tables = payingAccount({
      itemType: 'EXTRA_CHANNEL',
      providerQuantity: 1,
      isDefault: false,
    });
    const { service } = seed(tables);

    await service.handleEvent(
      'subscription.updated',
      subEvent('active', { units: 4 }),
    );

    expect(providerRows()[0].providerQuantity).toBe(4);
  });

  it('leaves the recorded quantity alone when the event carries no units', async () => {
    // `units` is null for every non-unit subscription — the base plan included.
    // Clearing the column on those events would wipe a real add-on quantity
    // the moment any unrelated lifecycle event arrived.
    const tables = payingAccount({
      itemType: 'EXTRA_CHANNEL',
      providerQuantity: 3,
      isDefault: false,
    });
    const { service } = seed(tables);

    await service.handleEvent('subscription.updated', subEvent('active'));

    expect(providerRows()[0].providerQuantity).toBe(3);
  });

  it('reads item_type from the checkout metadata, so an add-on does not claim is_default', async () => {
    // At Polar an add-on is its OWN subscription arriving through this same
    // path. Assuming BASE_PLAN would overwrite the plan row with an add-on's
    // product id, and an add-on insert claiming `is_default` would raise 23505
    // against the partial unique index AFTER Polar had taken the money.
    const { service } = seed({
      ...payingAccount(),
      plans: [{ code: 'PRO' }],
    });

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        id: POLAR_ADDON_SUB,
        productId: PRODUCT_CHANNEL,
        metadata: {
          user_id: 'user-1',
          item_type: 'EXTRA_CHANNEL',
          plan_code: 'PRO',
        },
      }),
    );

    const addon = providerRows().find(
      (r) => r.providerSubscriptionId === POLAR_ADDON_SUB,
    );
    expect(addon).toMatchObject({
      itemType: 'EXTRA_CHANNEL',
      isDefault: false,
      providerPriceId: PRODUCT_CHANNEL,
    });
    // Exactly one default, still on the base plan.
    expectDefaultInvariant();
    expect(baseRow().isDefault).toBe(true);
  });

  it('GRANTS THE CAPACITY an add-on checkout was paid for', async () => {
    // THE BUG THIS TEST EXISTS FOR, and it is the customer-facing one: the
    // money moves and the capacity does not.
    //
    // At Polar a first add-on purchase CANNOT complete through the API — the
    // product is its own subscription, so `purchaseAddon` returns
    // `checkout_required` and `addon.service` deliberately writes no
    // bookkeeping:
    //
    //   "Nothing has been bought yet: return the url so the frontend can
    //    redirect, and leave limits and bookkeeping to the webhook that fires
    //    once the customer pays."
    //
    // That webhook is THIS one, and it wrote only `provider_subscriptions`.
    // `applyPurchasedPlan` returns early on `itemType !== 'BASE_PLAN'`, and
    // the BASE_PLAN limits call passes `extraChannels: 0` on the stated
    // assumption that "any add-on bought later fans its own limits out
    // through addon.service" — which, for a checkout, never runs.
    //
    // So the two sides each deferred to the other and nobody wrote the row.
    // `getAddonQuantities` reads `subscription_items`, which is what every
    // limit check and `applyLimitsToAllWorkspaces` derive capacity from, so an
    // empty table means the customer keeps their plan's bare allowance while
    // Polar bills them for the extra every month.
    //
    // Verified against production: `provider_subscriptions` holds a live
    // EXTRA_CHANNEL row and two paid Polar orders exist, while
    // `/billing/.../overview` still reports `channels: {used: 3, limit: 5}` —
    // BASIC's plain seed limit, with nothing added for the add-on.
    const { service, limits } = seed({
      ...payingAccount(),
      plans: [{ code: 'PRO' }],
    });

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        id: POLAR_ADDON_SUB,
        productId: PRODUCT_CHANNEL,
        units: 2,
        metadata: {
          user_id: 'user-1',
          item_type: 'EXTRA_CHANNEL',
          plan_code: 'PRO',
        },
      }),
    );

    // 1. The bookkeeping row every limit check reads must exist, and must
    //    carry the units Polar is ACTUALLY billing — not a hardcoded 1.
    const items = store.rowsOf('subscription_items');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      subscriptionId: 42,
      itemType: 'EXTRA_CHANNEL',
      quantity: 2,
    });

    // 2. The provider row must END this event agreeing with it. The INSERT
    //    seeds 1 and `applyStatus` then writes Polar's real `units` in the
    //    same event, so what is pinned here is the state the two writes leave
    //    behind — the number `changeAddonQuantity` later reads to tell a
    //    raise from a cut.
    const addonRow = providerRows().find(
      (r) => r.providerSubscriptionId === POLAR_ADDON_SUB,
    );
    expect(addonRow?.providerQuantity).toBe(2);

    // 3. And the capacity must actually be applied. Asserting equality with
    //    the purchased number, never merely "not zero": a stale or partial
    //    value would satisfy a non-zero check while still short-changing the
    //    customer.
    expect(limits.applyLimitsToAllWorkspaces).toHaveBeenCalledWith(
      'user-1',
      'PRO',
      expect.objectContaining({ extraChannels: 2 }),
    );
  });

  it('WRITES THE PURCHASED CAPACITY to workspace_usage, not just the item row', async () => {
    // THE SECOND HALF OF THE SAME BUG, and asserting the call above could
    // never catch it.
    //
    // `workspace_usage` splits capacity across TWO columns, and
    // `limit-resolver.util.ts` says which is which: `channelsLimit` /
    // `membersLimit` hold the PLAN's base allowance and deliberately exclude
    // add-ons, while `extra*Purchased` holds what was bought. Every reader
    // computes the ceiling as `limit + extraPurchased`
    // (`usage.service.ts:131`, `ai-token.service.ts:248`, and six more).
    //
    // `applyLimitsToAllWorkspaces` fans out `buildUsageFanout`, which calls
    // `resolveWorkspaceLimits` — and that returns the BASE limits only. It
    // never touches `extra*Purchased`. So the grant wrote the bookkeeping row,
    // called the limits applier, and the purchased column stayed 0:
    // `revoke-entitlements.util.ts` states it outright — "these three columns
    // are the only record of purchased capacity".
    //
    // `addon.service` gets this right on its OWN path
    // (`updateUsageLimitsForAddon` writes `extraMembersPurchased`), which is
    // exactly why the gap hid: the API path for an add-on that already has a
    // row works, and only the CHECKOUT path — the one that reaches this
    // webhook — was short.
    //
    // Verified on production after the first fix deployed: buying
    // EXTRA_MEMBER through a real Polar checkout moved `nextInvoice` from
    // $17 to $20 and created the `subscription_items` row, while
    // `/overview` still reported `members: {used: 1, limit: 2}` — BASIC's
    // bare two seats, with the paid-for third missing.
    //
    // This asserts the COLUMN, not the mock's arguments. A mocked writer
    // asserted only to have been called proves nothing about what the row
    // ends up holding.
    const { service } = seed({
      ...payingAccount(),
      plans: [{ code: 'PRO' }],
      // TWO workspaces, and the OLDEST is not the one listed first. Purchased
      // seats land on the primary workspace only — `resolveWorkspaceLimits`
      // gives channels and seats to the primary and zero to the rest, and
      // `addon.service.updateUsageLimitsForAddon` writes
      // `getPrimaryWorkspaceId` alone. A second workspace is what makes that
      // choice observable: with one row, "the primary" and "the first row"
      // are the same row and any implementation passes.
      workspace: [
        {
          id: 'ws-new',
          ownerId: 'user-1',
          createdAt: new Date('2026-06-01T00:00:00Z'),
          deletedAt: null,
        },
        {
          id: 'ws-primary',
          ownerId: 'user-1',
          createdAt: new Date('2026-01-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
      workspace_usage: [
        {
          id: 1,
          workspaceId: 'ws-new',
          channelsLimit: 0,
          membersLimit: 0,
          aiTokensLimit: 100000,
          extraChannelsPurchased: 0,
          extraMembersPurchased: 0,
          extraAiTokensPurchased: 0,
        },
        {
          id: 2,
          workspaceId: 'ws-primary',
          channelsLimit: 8,
          membersLimit: 3,
          aiTokensLimit: 100000,
          extraChannelsPurchased: 0,
          extraMembersPurchased: 0,
          extraAiTokensPurchased: 0,
        },
      ],
    });

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        id: POLAR_ADDON_SUB,
        productId: PRODUCT_MEMBER,
        units: 2,
        metadata: {
          user_id: 'user-1',
          item_type: 'EXTRA_MEMBER',
          plan_code: 'PRO',
        },
      }),
    );

    const usage = store.rowsOf('workspace_usage');
    const primary = usage.find((u) => u.workspaceId === 'ws-primary');
    const other = usage.find((u) => u.workspaceId === 'ws-new');

    // The purchased seats, on the column every reader adds to the base, and
    // on the PRIMARY workspace — not merely on some row.
    expect(primary?.extraMembersPurchased).toBe(2);

    // And nowhere else. One purchase granted to every workspace would hand
    // the account as many extra seats as it owns workspaces, for one payment.
    expect(other?.extraMembersPurchased).toBe(0);

    // The base allowance is NOT inflated by the same purchase: writing the
    // total into both columns would double-count it, which is the precise
    // failure `limit-resolver.util.ts` documents (PRO's 8 channels plus 3
    // bought yielding 14 usable for 11 paid).
    expect(primary?.membersLimit).toBe(3);
  });

  it('APPLIES A DEFERRED CUT from Polar units on a live event', async () => {
    // THE HALF THAT MAKES THE DEFERRAL SAFE.
    //
    // `addon.service.removeAddon` now leaves `subscription_items.quantity`
    // and `extra*Purchased` ALONE when the adapter reports
    // `defersAddonDecrease` — Polar's `PRORATION_DOWN` is `next_period`, so
    // it keeps billing the OLD units until the period ends and parks the new
    // number in `pending_update.units`.
    //
    // That is only correct if something later applies the cut. Without this
    // re-grant the trade would be strictly WORSE than the bug it replaced:
    // instead of losing capacity early, the customer would keep it for free
    // forever.
    //
    // Driven by Polar's own `units`, never by a number of ours, and ABSOLUTE
    // rather than additive — so the same event redelivered converges instead
    // of stacking.
    const { service } = seed({
      ...payingAccount(),
      plans: [{ code: 'PRO' }],
      provider_subscriptions: [
        {
          id: 1,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'BASE_PLAN',
          providerSubscriptionId: POLAR_SUB,
          providerStatus: 'active',
          isDefault: true,
          endsAt: null,
        },
        {
          id: 2,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'EXTRA_MEMBER',
          providerSubscriptionId: POLAR_ADDON_SUB,
          providerStatus: 'active',
          isDefault: false,
          endsAt: null,
          providerQuantity: 3,
        },
      ],
      // Three seats were bought and are still entitled: the customer asked to
      // drop to one, and Polar bills three until the period ends.
      subscription_items: [
        {
          id: 1,
          subscriptionId: 42,
          itemType: 'EXTRA_MEMBER',
          quantity: 3,
          unitPriceCents: 300,
          stripePriceId: PRODUCT_MEMBER,
        },
      ],
      workspace: [
        {
          id: 'ws-primary',
          ownerId: 'user-1',
          createdAt: new Date('2026-01-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
      workspace_usage: [
        {
          id: 1,
          workspaceId: 'ws-primary',
          channelsLimit: 8,
          membersLimit: 3,
          aiTokensLimit: 100000,
          extraChannelsPurchased: 0,
          extraMembersPurchased: 3,
          extraAiTokensPurchased: 0,
        },
      ],
    });

    // The renewal that actually applies the cut: Polar now reports ONE unit.
    await service.handleEvent(
      'subscription.updated',
      subEvent('active', {
        id: POLAR_ADDON_SUB,
        productId: PRODUCT_MEMBER,
        units: 1,
        metadata: {
          user_id: 'user-1',
          item_type: 'EXTRA_MEMBER',
          plan_code: 'PRO',
        },
      }),
    );

    // The entitlement follows the provider down.
    const usage = store.rowsOf('workspace_usage');
    expect(
      usage.find((u) => u.workspaceId === 'ws-primary')?.extraMembersPurchased,
    ).toBe(1);

    // And the bookkeeping row the rest of the app reads for quantities.
    const item = store
      .rowsOf('subscription_items')
      .find((i) => i.itemType === 'EXTRA_MEMBER');
    expect(item?.quantity).toBe(1);
  });

  it('does NOT touch add-on capacity when Polar reports no units', async () => {
    // `units` is null for every non-unit subscription, so a missing value must
    // never be read as a quantity.
    //
    // DEFENDED TWICE, and this test is honest about which layer it pins.
    // Removing the webhook's own `typeof sub.units === 'number'` guard does
    // NOT change the outcome, because `grantAddonFromCheckout` refuses a
    // non-positive quantity itself ("refusing to write a bookkeeping row").
    // Mutation-tested: the call-site guard is unobservable from here.
    //
    // So what this pins is the OUTCOME both layers exist to protect — a live
    // add-on survives an event that carries no units — rather than claiming
    // to prove the guard. Kept because that outcome is the thing that would
    // cost a customer their capacity, and it would otherwise be untested.
    const { service } = seed({
      ...payingAccount(),
      plans: [{ code: 'PRO' }],
      provider_subscriptions: [
        {
          id: 1,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'BASE_PLAN',
          providerSubscriptionId: POLAR_SUB,
          providerStatus: 'active',
          isDefault: true,
          endsAt: null,
        },
        {
          id: 2,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'EXTRA_MEMBER',
          providerSubscriptionId: POLAR_ADDON_SUB,
          providerStatus: 'active',
          isDefault: false,
          endsAt: null,
          providerQuantity: 2,
        },
      ],
      subscription_items: [
        {
          id: 1,
          subscriptionId: 42,
          itemType: 'EXTRA_MEMBER',
          quantity: 2,
          unitPriceCents: 300,
          stripePriceId: PRODUCT_MEMBER,
        },
      ],
      workspace: [
        {
          id: 'ws-primary',
          ownerId: 'user-1',
          createdAt: new Date('2026-01-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
      workspace_usage: [
        {
          id: 1,
          workspaceId: 'ws-primary',
          channelsLimit: 8,
          membersLimit: 3,
          aiTokensLimit: 100000,
          extraChannelsPurchased: 0,
          extraMembersPurchased: 2,
          extraAiTokensPurchased: 0,
        },
      ],
    });

    await service.handleEvent(
      'subscription.updated',
      subEvent('active', {
        id: POLAR_ADDON_SUB,
        productId: PRODUCT_MEMBER,
        units: null,
        metadata: {
          user_id: 'user-1',
          item_type: 'EXTRA_MEMBER',
          plan_code: 'PRO',
        },
      }),
    );

    // Untouched, both halves.
    const usage = store.rowsOf('workspace_usage');
    expect(
      usage.find((u) => u.workspaceId === 'ws-primary')?.extraMembersPurchased,
    ).toBe(2);
    expect(
      store
        .rowsOf('subscription_items')
        .find((i) => i.itemType === 'EXTRA_MEMBER')?.quantity,
    ).toBe(2);
  });

  it('converts an AI-token pack into TOKENS, not a pack count', async () => {
    // A pack is not a unit. `addon_pricing.unitsPerQuantity` is 1 for seats,
    // channels and workspaces but 5000 for an AI-token pack, and
    // `extraAiTokensPurchased` is read as a TOKEN count
    // (`ai-token.service.ts:248` adds it straight onto the monthly quota).
    //
    // `addon.service` documents the same bug from its own path: "Without it
    // the AI-token limit grew by the pack COUNT (e.g. +1) instead of +5000
    // tokens." Two packs must land as 10000 tokens, so this asserts the
    // multiplied number — a check for "not zero", or for the pack count,
    // would pass while the customer silently got 1/5000th of what they
    // bought.
    const { service } = seed({
      ...payingAccount(),
      plans: [{ code: 'PRO' }],
      addon_pricing: [
        {
          planCode: 'PRO',
          addonType: 'EXTRA_AI_TOKENS',
          pricePerUnitCents: 900,
          unitsPerQuantity: 5000,
          stripePriceId: null,
        },
      ],
      workspace: [
        {
          id: 'ws-primary',
          ownerId: 'user-1',
          createdAt: new Date('2026-01-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
      workspace_usage: [
        {
          id: 1,
          workspaceId: 'ws-primary',
          channelsLimit: 8,
          membersLimit: 3,
          aiTokensLimit: 100000,
          extraChannelsPurchased: 0,
          extraMembersPurchased: 0,
          extraAiTokensPurchased: 0,
        },
      ],
    });

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        id: POLAR_ADDON_SUB,
        productId: PRODUCT_TOKENS,
        units: 2,
        metadata: {
          user_id: 'user-1',
          item_type: 'EXTRA_AI_TOKENS',
          plan_code: 'PRO',
        },
      }),
    );

    const primary = store
      .rowsOf('workspace_usage')
      .find((u) => u.workspaceId === 'ws-primary');

    expect(primary?.extraAiTokensPurchased).toBe(10000);

    // The item row keeps the PURCHASED quantity — packs, not tokens. The two
    // columns count different things, and conflating them would make
    // `getAddonQuantities` multiply by 5000 a second time.
    const item = store
      .rowsOf('subscription_items')
      .find((i) => i.itemType === 'EXTRA_AI_TOKENS');
    expect(item?.quantity).toBe(2);
  });

  it('grants EXTRA_WORKSPACE no usage column, because it has none', async () => {
    // EXTRA_WORKSPACE raises `maxWorkspaces`, which `getWorkspaceLimits`
    // computes LIVE from plan + items and never materializes into
    // `workspace_usage`. `addon.service.updateUsageLimitsForAddon` returns
    // early for it for exactly that reason.
    //
    // Giving it a column would be worse than useless. `limit-resolver.util.ts`
    // keeps purchased workspaces at ZERO channels on purpose: "if a purchased
    // workspace carried the tier's channel allowance, buying a workspace
    // would be a cheaper route to channels whenever price(EXTRA_WORKSPACE) <
    // channelsPerWorkspace x price(EXTRA_CHANNEL)". Writing this add-on into
    // `extraChannelsPurchased` would open that arbitrage from the checkout
    // path alone, while the API path stayed closed.
    //
    // The item row IS still written — `getAddonQuantities` folds it into
    // `extraWorkspaces`, which is how the live ceiling is computed.
    const { service } = seed({
      ...payingAccount(),
      plans: [{ code: 'PRO' }],
      workspace: [
        {
          id: 'ws-primary',
          ownerId: 'user-1',
          createdAt: new Date('2026-01-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
      workspace_usage: [
        {
          id: 1,
          workspaceId: 'ws-primary',
          channelsLimit: 8,
          membersLimit: 3,
          aiTokensLimit: 100000,
          extraChannelsPurchased: 0,
          extraMembersPurchased: 0,
          extraAiTokensPurchased: 0,
        },
      ],
    });

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        id: POLAR_ADDON_SUB,
        productId: PRODUCT_WORKSPACE,
        units: 3,
        metadata: {
          user_id: 'user-1',
          item_type: 'EXTRA_WORKSPACE',
          plan_code: 'PRO',
        },
      }),
    );

    const primary = store
      .rowsOf('workspace_usage')
      .find((u) => u.workspaceId === 'ws-primary');

    // Not one of the three purchased columns moved.
    expect(primary?.extraChannelsPurchased).toBe(0);
    expect(primary?.extraMembersPurchased).toBe(0);
    expect(primary?.extraAiTokensPurchased).toBe(0);

    // And the bookkeeping row, which is where a purchased workspace counts.
    const item = store
      .rowsOf('subscription_items')
      .find((i) => i.itemType === 'EXTRA_WORKSPACE');
    expect(item?.quantity).toBe(3);
  });

  it('TAKES BACK the purchased column when one add-on is revoked', async () => {
    // THE OTHER HALF OF THE SAME COLUMN, and it only became reachable once
    // the grant started writing it.
    //
    // `revokeBasePlan` zeroes all three `extra*Purchased` columns and says
    // exactly why: "these three columns are the only record of purchased
    // capacity — and they are always read ON TOP of the written limit
    // (`usage.service.ts:131` for seats, `ai-token.service.ts:248` for the
    // live AI quota). Re-applying FREE above therefore does NOT take them
    // back: without this the account keeps every seat and AI credit it
    // bought, for free, indefinitely."
    //
    // `revokeAddon` deleted the `subscription_items` row and did not. So an
    // account that cancelled ONE add-on kept its purchased seats or AI
    // credits forever while Polar billed nothing for them — and the
    // re-applied limits cannot undo it, because
    // `applyLimitsToAllWorkspaces` writes the four BASE columns only.
    //
    // Scoped to the ONE add-on being revoked, never all three columns: the
    // account's other add-ons are still being paid for, and
    // `revokeBasePlan`'s blanket zeroing is correct only because the whole
    // account is ending there.
    const { service } = seed({
      ...payingAccount(),
      plans: [{ code: 'PRO' }],
      provider_subscriptions: [
        {
          id: 1,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'BASE_PLAN',
          providerSubscriptionId: POLAR_SUB,
          providerPriceId: PRODUCT_BASE,
          providerQuantity: 1,
          providerStatus: 'active',
          isDefault: true,
          endsAt: null,
        },
        {
          id: 2,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'EXTRA_MEMBER',
          providerSubscriptionId: POLAR_ADDON_SUB,
          providerPriceId: PRODUCT_MEMBER,
          providerQuantity: 4,
          providerStatus: 'active',
          isDefault: false,
          endsAt: null,
        },
      ],
      subscription_items: [
        {
          id: 10,
          subscriptionId: 42,
          itemType: 'EXTRA_MEMBER',
          stripePriceId: '',
          quantity: 4,
          unitPriceCents: 300,
        },
        {
          id: 11,
          subscriptionId: 42,
          itemType: 'EXTRA_CHANNEL',
          stripePriceId: '',
          quantity: 2,
          unitPriceCents: 500,
        },
      ],
      workspace: [
        {
          id: 'ws-primary',
          ownerId: 'user-1',
          createdAt: new Date('2026-01-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
      workspace_usage: [
        {
          id: 1,
          workspaceId: 'ws-primary',
          channelsLimit: 8,
          membersLimit: 3,
          aiTokensLimit: 100000,
          extraChannelsPurchased: 2,
          extraMembersPurchased: 4,
          extraAiTokensPurchased: 0,
        },
      ],
    });

    await service.handleEvent(
      'subscription.revoked',
      subEvent('revoked', {
        id: POLAR_ADDON_SUB,
        productId: PRODUCT_MEMBER,
        metadata: { user_id: 'user-1', item_type: 'EXTRA_MEMBER' },
      }),
    );

    const primary = store
      .rowsOf('workspace_usage')
      .find((u) => u.workspaceId === 'ws-primary');

    // The revoked add-on's capacity is gone.
    expect(primary?.extraMembersPurchased).toBe(0);

    // The one still being PAID for is untouched. Zeroing all three — which is
    // what `revokeBasePlan` does — would strip capacity the customer is still
    // billed for every month.
    expect(primary?.extraChannelsPurchased).toBe(2);

    // And the surviving bookkeeping row proves the delete was scoped too.
    const items = store.rowsOf('subscription_items');
    expect(items.map((i) => i.itemType)).toEqual(['EXTRA_CHANNEL']);
  });

  it('REFUSES to attach a subscription whose customer is not the named user', async () => {
    // THE ONE FINDING THAT CROSSES AN ACCOUNT BOUNDARY.
    //
    // `createRowFromCheckout` resolved our account from
    // `metadata.user_id` alone, and metadata is set by whoever opens the
    // checkout. Polar's public checkout API accepts client-supplied metadata,
    // so a paying customer could create their OWN checkout naming SOMEONE
    // ELSE's uuid, pay for our cheapest product, and have Polar deliver a
    // GENUINELY SIGNED `subscription.created` for the victim's account.
    //
    // `applyPurchasedPlan` would then write the victim's `plan_code` and
    // rewrite `workspace_usage` on every workspace they own; `rehomeDefault`
    // could move `is_default` onto the attacker's row, which puts the
    // victim's cancel and plan-change paths on the ATTACKER's Polar
    // subscription; and the attacker cancelling their own $1 product would
    // drop the victim to FREE and delete their `subscription_items`. Naming a
    // CHEAPER plan is a downgrade attack on a paying customer for the price
    // of one month of the cheapest tier.
    //
    // The authoritative identity was in the same payload all along:
    // `customer.external_id` is what Polar stores from the
    // `external_customer_id` our adapter sends on every checkout, it is
    // unique per organization, and Polar's spec says "Once set, it can't be
    // updated." Metadata is a hint; this is the fact.
    //
    // Asserts the victim is untouched, not merely that a warning was logged:
    // a log line is not a security boundary.
    const { service, limits } = seed({
      subscriptions: [
        {
          id: 42,
          userId: 'victim-user',
          planCode: 'BASIC',
          status: 'active',
          cancelAtPeriodEnd: false,
        },
      ],
      provider_subscriptions: [],
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
      plans: [{ code: 'BASIC' }, { code: 'ENTERPRISE' }],
    });

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        id: 'polar_sub_attacker',
        // Polar says this subscription belongs to the ATTACKER...
        externalId: 'attacker-user',
        // ...while the metadata claims the victim and a top tier.
        metadata: {
          user_id: 'victim-user',
          item_type: 'BASE_PLAN',
          plan_code: 'ENTERPRISE',
        },
      }),
    );

    // No row attached to the victim's subscription.
    expect(store.rowsOf('provider_subscriptions')).toHaveLength(0);

    // The victim's plan is untouched — not upgraded, and not downgraded.
    expect(
      store.rowsOf('subscriptions').find((r) => r.id === 42)?.planCode,
    ).toBe('BASIC');

    // And nothing rewrote the victim's limits.
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
  });

  it('REFUSES a subscription with NO external_id, because omitting it is the bypass', async () => {
    // THIS TEST ASSERTED THE OPPOSITE, AND THE OPPOSITE WAS EXPLOITABLE.
    //
    // The guard above was first written as `externalId && externalId !== userId`
    // — refuse a DISAGREEING id, allow an absent one — reasoning that Polar
    // does not mark `external_id` required, so an operator-created dashboard
    // subscription carries none and refusing it would strand a paying
    // account.
    //
    // That reasoning ignored who controls the field. Polar's public
    // `CheckoutProductsCreate` schema requires only `products` and accepts
    // BOTH `external_customer_id` (nullable) and `metadata` from the client.
    // So an attacker crafting their own checkout simply OMITS
    // `external_customer_id` while setting `metadata.user_id` to the victim's
    // uuid — the guard skips, and the cross-account attach works exactly as
    // it did before the guard existed. A gate that an attacker can switch off
    // by leaving a field out is not a gate.
    //
    // Fail CLOSED instead. This costs nothing for real traffic: both
    // `v1/checkouts/` calls in `polar.adapter.ts` send
    // `external_customer_id: userId`, and Polar's own semantics are an upsert
    // ("Otherwise, a new customer will be created with this external ID
    // set"), so every subscription born from our flow carries it. A
    // dashboard-created subscription now needs an admin path rather than
    // automatic attachment — which is the right place for a decision no
    // payload can authenticate.
    const { service, limits } = seed({
      subscriptions: [
        {
          id: 42,
          userId: 'user-1',
          planCode: 'FREE',
          status: 'active',
          cancelAtPeriodEnd: false,
        },
      ],
      provider_subscriptions: [],
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
      plans: [{ code: 'FREE' }, { code: 'PRO' }],
    });

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        // Polar reports no external id at all...
        externalId: null,
        // ...while the metadata names an account and a paid plan.
        metadata: {
          user_id: 'user-1',
          item_type: 'BASE_PLAN',
          plan_code: 'PRO',
        },
      }),
    );

    expect(store.rowsOf('provider_subscriptions')).toHaveLength(0);

    // The plan is NOT applied from an unauthenticated claim.
    expect(
      store.rowsOf('subscriptions').find((r) => r.id === 42)?.planCode,
    ).toBe('FREE');
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
  });

  it('REFUSES an item_type that is not one of ours, instead of granting it', async () => {
    // `item_type` came from the same forgeable metadata as `user_id` and was
    // never checked against `PROVIDER_ITEM_TYPES` — unlike `revokeAddon`,
    // which does guard, and unlike `plan_code`, which is validated against
    // the `plans` table.
    //
    // Two consequences, both reachable with the attacker's OWN account, so
    // the identity guard above does not close them:
    //
    // 1. UNPAID CAPACITY. The grant looks the string up in
    //    `PURCHASED_CAPACITY_COLUMN`, so buying the CHEAPEST product with
    //    `item_type: 'EXTRA_AI_TOKENS'` and `units: 500` writes 2,500,000
    //    credits onto the workspace. The price lookup misses — there is no
    //    `addon_pricing` row for that product — and the grant treats a
    //    missing price as NON-FATAL on purpose ("the customer IS being
    //    billed... Only the money figure is unknown"), which is right for a
    //    real purchase and is exactly what makes a forged one land free.
    //
    // 2. A 500 LOOP. `item_type` is `varchar(30) NOT NULL`, so a 40-character
    //    string raises Postgres 22001 on the INSERT. `handleSubscription` has
    //    no try/catch, so that escapes as a 500 AFTER Polar took the money —
    //    and Polar retries it five times, walking a shared endpoint toward
    //    its ten-consecutive-failure auto-disable. One crafted payload would
    //    then break webhooks for EVERY customer.
    //
    // Refused, not defaulted to BASE_PLAN: defaulting would write an add-on's
    // product id over the account's real plan row.
    const { service, limits } = seed({
      ...payingAccount(),
      plans: [{ code: 'PRO' }],
      workspace: [
        {
          id: 'ws-primary',
          ownerId: 'user-1',
          createdAt: new Date('2026-01-01T00:00:00Z'),
          deletedAt: null,
        },
      ],
      workspace_usage: [
        {
          id: 1,
          workspaceId: 'ws-primary',
          channelsLimit: 8,
          membersLimit: 3,
          aiTokensLimit: 100000,
          extraChannelsPurchased: 0,
          extraMembersPurchased: 0,
          extraAiTokensPurchased: 0,
        },
      ],
    });

    const before = providerRows().length;

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        id: 'polar_sub_forged',
        units: 500,
        metadata: {
          user_id: 'user-1',
          item_type: 'EXTRA_AI_TOKENS_'.repeat(3),
          plan_code: 'PRO',
        },
      }),
    );

    // No row written for the forged type.
    expect(providerRows()).toHaveLength(before);
    expect(store.rowsOf('subscription_items')).toHaveLength(0);

    // And no capacity granted on any column.
    const usage = store
      .rowsOf('workspace_usage')
      .find((u) => u.workspaceId === 'ws-primary');
    expect(usage?.extraAiTokensPurchased).toBe(0);
    expect(usage?.extraChannelsPurchased).toBe(0);
    expect(usage?.extraMembersPurchased).toBe(0);
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
  });

  it('attaches a Polar base plan beside a LIVE Lemon Squeezy default without violating the index', async () => {
    // THE CUTOVER SHAPE, and the one this path actually met in the sandbox.
    //
    // An account already billed by another provider holds a live
    // `is_default` row. `provider_subscriptions_one_default_idx` is partial
    // (`(subscription_id) WHERE is_default`), so the ON CONFLICT target —
    // `(subscription_id, provider, item_type)` — cannot absorb it: a Polar
    // BASE_PLAN insert that hardcodes `isDefault: true` resolves no conflict
    // and raises 23505 instead. That escaped `handleEvent` as a 500 AFTER
    // Polar had charged the card, and Polar retried the same event five
    // times into the same violation, driving the endpoint toward its
    // ten-consecutive-failure auto-disable.
    //
    // The add-on test above does NOT cover this: there the incumbent default
    // is Polar's own base plan and the arriving row is an add-on, which asks
    // for no flag. Here the arriving row is itself a base plan and the
    // incumbent belongs to a DIFFERENT provider.
    const { service } = seed({
      subscriptions: [
        {
          id: 42,
          userId: 'user-1',
          planCode: 'PRO',
          status: 'active',
          cancelAtPeriodEnd: false,
        },
      ],
      provider_subscriptions: [
        {
          id: 1,
          subscriptionId: 42,
          provider: 'lemonsqueezy',
          itemType: 'BASE_PLAN',
          providerSubscriptionId: 'ls_sub_1',
          providerQuantity: 1,
          providerStatus: 'active',
          isDefault: true,
          endsAt: null,
        },
      ],
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
      plans: [{ code: 'BASIC' }, { code: 'PRO' }],
    });

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        metadata: {
          user_id: 'user-1',
          workspace_id: 'ws-1',
          item_type: 'BASE_PLAN',
          plan_code: 'BASIC',
        },
      }),
    );

    // The row LANDED: a swallowed 23505 would leave Polar charging an
    // account that holds no record of it.
    const polarRow = providerRows().find((r) => r.provider === 'polar');
    expect(polarRow).toMatchObject({
      itemType: 'BASE_PLAN',
      providerSubscriptionId: POLAR_SUB,
    });

    // And the incumbent KEEPS the flag: Lemon Squeezy is still the provider
    // that can actually be cancelled, so `rehomeDefault` must not hand the
    // slot to Polar while that row is live.
    expectDefaultInvariant();
    expect(polarRow?.isDefault).toBe(false);
    expect(
      providerRows().find((r) => r.provider === 'lemonsqueezy')?.isDefault,
    ).toBe(true);
  });

  it('refuses to create a row for any other event type', async () => {
    // An event for a subscription we hold no row for must not claim
    // `is_default` for an account whose provider is not yet decided. Only
    // `created` and `active` may create.
    const { service } = seed(freshSignup());

    for (const eventType of [
      'subscription.updated',
      'subscription.canceled',
      'subscription.revoked',
      'subscription.past_due',
      'subscription.cycled',
    ]) {
      await service.handleEvent(
        eventType,
        subEvent('active', { metadata: { user_id: 'user-1' } }),
      );
    }

    expect(providerRows()).toHaveLength(0);
    // ...and the plan was not granted either, since there was no row to carry
    // it. An `updated` that could create one would be a free plan upgrade for
    // anyone who can guess a subscription id.
    expect(subRow().planCode).toBe('FREE');
  });

  it('writes nothing when metadata names no user', async () => {
    const { service } = seed(freshSignup());
    await service.handleEvent('subscription.created', subEvent('active'));
    expect(providerRows()).toHaveLength(0);
  });

  it('writes nothing when the named user has no subscription row', async () => {
    const { service } = seed({
      subscriptions: [],
      provider_subscriptions: [],
      plans: [{ code: 'BASIC' }],
    });
    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        metadata: { user_id: 'ghost', plan_code: 'BASIC' },
      }),
    );
    expect(providerRows()).toHaveLength(0);
  });

  it('REFUSES a numeric user_id rather than coercing it onto a uuid column', async () => {
    // This test asserted the OPPOSITE until the uuid column was checked.
    //
    // The old reasoning was sound as far as it went: Polar's metadata values
    // are typed `string | number | boolean`, and a `strOf` that accepted only
    // strings would read `null` and ORPHAN a paid subscription. That is why
    // `strOf` coerces a number, and for `provider_subscription_id` — a
    // `varchar` — it is the right trade.
    //
    // What it missed is that `subscriptions.user_id` is `uuid`. So
    // `eq(subscriptions.userId, '12345')` does not fail to match, it raises
    // Postgres 22P02 `invalid input syntax for type uuid`. Nothing in
    // `handleSubscription` catches, so that is a 500 AFTER the money moved,
    // retried five times into the shared endpoint's ten-failure auto-disable
    // budget — one malformed delivery breaking webhooks for every customer.
    //
    // The subscription is orphaned EITHER WAY, because no uuid column can
    // hold `12345`. The old assertion only looked like an attachment because
    // the `db` fake has no uuid parser and matched the seeded string
    // `'12345'` — the shape of mistake this repo has already recorded once:
    // a mocked writer proves nothing about what the database accepts.
    //
    // So the choice is between orphaned quietly with an error log a human can
    // act on, and orphaned while taking the endpoint down for everybody.
    const { service } = seed({
      subscriptions: [
        { id: 42, userId: '12345', planCode: 'FREE', status: 'active' },
      ],
      provider_subscriptions: [],
      plans: [{ code: 'BASIC' }],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        metadata: { user_id: 12345, plan_code: 'BASIC' },
      }),
    );

    expect(providerRows()).toHaveLength(0);
  });

  it('still coerces a numeric metadata value where the column is a varchar', async () => {
    // The HALF OF THE OLD TEST THAT WAS RIGHT, kept rather than deleted.
    //
    // `strOf`'s number handling must survive the guard above: a `varchar`
    // column can hold `'12345'`, and refusing it there would orphan a
    // subscription for a type Polar's own schema permits. Here `units`
    // arrives as a number and `provider_quantity` must carry it.
    //
    // (A bare `String(value)` would be the opposite mistake: an object would
    // become the literal '[object Object]' and be written into
    // `provider_subscription_id`.)
    const { service } = seed({
      ...payingAccount(),
      plans: [{ code: 'PRO' }],
    });

    await service.handleEvent(
      'subscription.updated',
      subEvent('active', { units: 7 }),
    );

    expect(subRow() && providerRows()[0].providerQuantity).toBe(7);
  });

  it('a redelivery UPSERTS onto the same row instead of duplicating it', async () => {
    // Polar retries any non-2xx and delivers at-least-once. A second row would
    // mean two live subscriptions on one account, and two rows both claiming
    // `is_default` is a 23505 the retry can never resolve.
    const { service } = seed(freshSignup());
    const event = subEvent('active', {
      metadata: { user_id: 'user-1', plan_code: 'BASIC' },
    });

    await service.handleEvent('subscription.created', event);
    await service.handleEvent('subscription.created', event);
    await service.handleEvent('subscription.active', event);

    expect(providerRows()).toHaveLength(1);
    expectDefaultInvariant();
  });
});

// ================================================= the purchased plan

describe('PolarWebhookService: the plan the checkout bought', () => {
  it('puts the account on the plan the checkout named', async () => {
    // THE point of the purchase. `applyStatus` carries the STATUS but never the
    // plan, so without this the customer pays, the provider row is written, the
    // status goes `active` — and `plan_code` stays FREE. They are billed for
    // Basic and hold Free's limits.
    //
    // Seeded on FREE deliberately: an account already on a paid plan passes
    // this test with the write deleted, which is how the same bug hid in the
    // Paddle suite behind 33 green tests.
    const { service } = seed(freshSignup());

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        metadata: { user_id: 'user-1', plan_code: 'BASIC' },
      }),
    );

    expect(subRow().planCode).toBe('BASIC');
  });

  it('refreshes the WORKSPACE LIMITS, not just the plan column', async () => {
    // `plan_code` is what the UI shows; `workspace_usage` is what actually
    // GATES. They are separate rows, and on the Paddle path nothing wrote the
    // second — so an account read "Basic plan" while still holding Free's
    // channel, seat, AI and storage limits, paying for a plan it could not use.
    // Only plan CHANGES and the Stripe webhook refreshed limits; a first
    // purchase through a hosted checkout had no such moment. This is it.
    const { service, limits } = seed(freshSignup());

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        metadata: { user_id: 'user-1', plan_code: 'BASIC' },
      }),
    );

    // Exact arguments, and the add-ons are ZERO on purpose: this is the base
    // plan arriving, and any add-on bought later fans its own limits out
    // through `addon.service`. Passing anything else would count a purchase
    // twice.
    expect(limits.applyLimitsToAllWorkspaces).toHaveBeenCalledWith(
      'user-1',
      'BASIC',
      {
        extraChannels: 0,
        extraMembers: 0,
        extraWorkspaces: 0,
        extraAiTokens: 0,
      },
    );
  });

  it('applies the plan on a REDELIVERED event, not just the one that creates the row', async () => {
    // The bug this is written against actually shipped on Paddle. The plan
    // write lived inside `createRowFromCheckout`, which runs only when no
    // provider row exists yet — so a redelivery found the row, skipped the
    // creation, and skipped the plan with it. The account stayed on FREE while
    // paying for Basic, and no replay could repair it short of editing the
    // database.
    //
    // Polar makes it worse: `subscription.active` fires AGAIN on every
    // recovered payment, so this is not an edge case but the normal path.
    //
    // Seeded with the row ALREADY present, which is the state a redelivery
    // meets.
    const { service } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'FREE', status: 'active' },
      ],
      provider_subscriptions: [
        {
          id: 7,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'BASE_PLAN',
          providerSubscriptionId: POLAR_SUB,
          providerStatus: 'active',
          isDefault: true,
          endsAt: null,
        },
      ],
      plans: [{ code: 'BASIC' }],
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent(
      'subscription.active',
      subEvent('active', {
        metadata: { user_id: 'user-1', plan_code: 'BASIC' },
      }),
    );

    expect(subRow().planCode).toBe('BASIC');
    // And no duplicate row: the event is idempotent, not additive.
    expect(providerRows()).toHaveLength(1);
  });

  it('VALIDATES plan_code against the plans table and keeps the current plan when unknown', async () => {
    // The code comes back over a public endpoint. An unvalidated value would
    // put an arbitrary string in the column every limit check reads — and a
    // plan nothing can resolve is worse than the plan they already had.
    // (Signature verification proves the body is Polar's; this guards against
    // our own stale or mistyped metadata.)
    const { service, limits } = seed(freshSignup([{ code: 'BASIC' }]));

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        metadata: { user_id: 'user-1', plan_code: 'ENTERPRISE_XL' },
      }),
    );

    expect(subRow().planCode).toBe('FREE');
    // No limits either: raising them for a plan nothing can resolve would hand
    // out entitlements nobody bought.
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
    // The attachment still happened: the payment is real and the row must not
    // be lost over bad metadata. Throwing would 500 a delivery and lose both.
    expect(providerRows()).toHaveLength(1);
  });

  it('keeps the current plan when the checkout carries no plan_code at all', async () => {
    const { service, limits } = seed(freshSignup());

    await service.handleEvent(
      'subscription.created',
      subEvent('active', { metadata: { user_id: 'user-1' } }),
    );

    expect(subRow().planCode).toBe('FREE');
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
    expect(providerRows()).toHaveLength(1);
  });

  it('EARLY-RETURNS for a non-BASE_PLAN item, leaving the account plan alone', async () => {
    // An add-on's checkout carries its own metadata through this path. Letting
    // it write `plan_code` would be a no-op at best and a WRONG PLAN at worst —
    // an account on PRO buying an extra channel would be moved to whatever the
    // add-on's metadata happened to name.
    const { service, limits } = seed({
      ...payingAccount(),
      plans: [{ code: 'PRO' }, { code: 'BASIC' }],
    });

    await service.handleEvent(
      'subscription.created',
      subEvent('active', {
        id: POLAR_ADDON_SUB,
        productId: PRODUCT_CHANNEL,
        metadata: {
          user_id: 'user-1',
          item_type: 'EXTRA_CHANNEL',
          // A plan code is present and must be IGNORED, not applied.
          plan_code: 'BASIC',
        },
      }),
    );

    expect(subRow().planCode).toBe('PRO');

    // Limits ARE re-applied — the add-on grant has to fan its new capacity
    // out — but they must be applied against the account's OWN plan. This
    // assertion is the sharper form of the "not called at all" it replaced:
    // that one passed for the wrong reason once the grant existed, and it
    // could never have caught the failure actually worth catching here, which
    // is the add-on's `plan_code` reaching the limits writer. A call naming
    // BASIC would hand a PRO account Basic's allowances.
    for (const call of limits.applyLimitsToAllWorkspaces.mock.calls) {
      expect(call[1]).toBe('PRO');
    }
  });

  it('does NOT re-grant a plan to an account that has since been revoked', async () => {
    // The guard is on a non-terminal STATUS. A replayed `subscription.active`
    // carrying a terminal status — or a late delivery for a subscription Polar
    // has already ended — must not resurrect the plan on a dead account.
    const { service, limits } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'FREE', status: 'canceled' },
      ],
      provider_subscriptions: [
        {
          id: 7,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'BASE_PLAN',
          providerSubscriptionId: POLAR_SUB,
          providerStatus: 'expired',
          isDefault: false,
          endsAt: null,
        },
      ],
      plans: [{ code: 'BASIC' }],
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent(
      'subscription.active',
      subEvent('canceled', {
        metadata: { user_id: 'user-1', plan_code: 'BASIC' },
      }),
    );

    expect(subRow().planCode).toBe('FREE');
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalledWith(
      'user-1',
      'BASIC',
      expect.anything(),
    );
  });
});

// ============================================ 🔥 cancel is NOT revoke

describe('PolarWebhookService: subscription.canceled is SCHEDULED, not terminal', () => {
  it('keeps the customer LIVE: status active, cancelAtPeriodEnd true, is_default KEPT', async () => {
    // 🔥 THE classic Polar integration bug, and the single most expensive thing
    // this file pins. `subscription.canceled` arrives with the status STILL
    // `active` and `cancel_at_period_end: true`: the customer has cancelled but
    // keeps access until `current_period_end`. Treating the EVENT as terminal
    // would drop someone to FREE with three paid weeks left, strip their
    // channels and seats, and release the `is_default` slot that names who is
    // billing them — and `subscription.uncanceled` exists precisely because
    // they can change their mind.
    const { service, limits, emails } = seed(payingAccount());

    await service.handleEvent(
      'subscription.canceled',
      subEvent('active', {
        cancelAtPeriodEnd: true,
        // Non-null for the WHOLE remaining paid period, and deliberately set
        // here: Polar's own field doc says "The subscription might still be
        // active if `cancel_at_period_end` is `true`", so reading this field as
        // terminal is the same bug by another route.
        canceledAt: '2027-03-02T00:00:00.000Z',
        endsAt: PERIOD_END,
      }),
    );

    // Our own row: still active, with the pending cancellation recorded.
    expect(subRow()).toMatchObject({
      status: 'active',
      cancelAtPeriodEnd: true,
      planCode: 'PRO',
    });
    // The provider row: alive, still the account's default, with the end date.
    const row = baseRow();
    expect(row.providerStatus).toBe('active');
    expect(row.isDefault).toBe(true);
    expect(isLive(row as never)).toBe(true);
    expect(row.endsAt).toEqual(new Date(PERIOD_END));
    expectDefaultInvariant();

    // Nothing was revoked and nobody was told their plan ended.
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
    expect(emails.planChanged).not.toHaveBeenCalled();
    expect(store.rowsOf('subscription_items')).toHaveLength(0);
  });

  it('a non-null canceled_at alone does not end anything', async () => {
    // Stated separately from the test above because it is a DIFFERENT mistake:
    // not "the event is terminal" but "the field is terminal". An ordinary
    // `subscription.updated` on a cancelled-but-running subscription carries a
    // non-null `canceled_at`, and a reader that gated on it would revoke a
    // paying customer on an event that changed nothing.
    const { service } = seed(payingAccount());

    await service.handleEvent(
      'subscription.updated',
      subEvent('active', {
        cancelAtPeriodEnd: true,
        canceledAt: '2027-03-02T00:00:00.000Z',
      }),
    );

    expect(subRow().status).toBe('active');
    expect(subRow().planCode).toBe('PRO');
    expect(isLive(baseRow() as never)).toBe(true);
    expectDefaultInvariant();
  });

  it('subscription.uncanceled CLEARS endsAt, so the row does not read expired', async () => {
    // A customer who changes their mind. Without clearing `ends_at` the row
    // keeps a date that eventually falls into the past, and `isLive` then reads
    // a `cancelled` row as dead while Polar is still charging them — the
    // account loses its own default while being billed.
    const { service } = seed(
      payingAccount({ endsAt: new Date(PERIOD_END), providerStatus: 'active' }),
    );
    store.rowsOf('subscriptions')[0].cancelAtPeriodEnd = true;

    await service.handleEvent(
      'subscription.uncanceled',
      subEvent('active', { cancelAtPeriodEnd: false }),
    );

    expect(baseRow().endsAt).toBeNull();
    expect(subRow().cancelAtPeriodEnd).toBe(false);
    expect(subRow().status).toBe('active');
    expect(isLive(baseRow() as never)).toBe(true);
    expectDefaultInvariant();
  });
});

// ================================================= termination

describe('PolarWebhookService: subscription.revoked is what ends access', () => {
  it('writes the row dead AND releases is_default, and drops the account to FREE', async () => {
    // Both halves matter. A dead row that keeps the flag makes the account read
    // as paying while nothing bills it, and the partial unique index allows
    // exactly one `is_default` row — so the customer could never re-subscribe.
    const { service } = seed(payingAccount());

    await service.handleEvent(
      'subscription.revoked',
      subEvent('canceled', {
        endedAt: '2027-03-01T00:00:00.000Z',
        currentPeriodEnd: PERIOD_END,
      }),
    );

    const row = baseRow();
    expect(row.isDefault).toBe(false);
    expect(row.renewsAt).toBeNull();
    expect(row.endsAt).toEqual(new Date('2027-03-01T00:00:00.000Z'));
    expect(isLive(row as never)).toBe(false);
    expectDefaultInvariant();

    expect(subRow()).toMatchObject({
      planCode: 'FREE',
      status: 'canceled',
      cancelAtPeriodEnd: false,
    });
  });

  it('writes the LITERAL "expired", not the status Polar sent', async () => {
    // `isLive` is a DENY-LIST that fails OPEN, and it does not know Polar's
    // `trial_ended`. A terminated row left holding that word would read as
    // STILL BILLING: it keeps the account's `is_default` slot, so a later real
    // signup raises 23505 AFTER the money has been taken.
    //
    // Asserted on the exact spelling AND through the real predicate, because
    // the spelling is the mechanism and the liveness is the invariant. Writing
    // the mapped status (`canceled`) would pass the liveness half and still be
    // the wrong fix — `trial_ended` is the case that proves it.
    const { service } = seed(payingAccount({ providerStatus: 'trialing' }));

    await service.handleEvent('subscription.updated', subEvent('trial_ended'));

    expect(baseRow().providerStatus).toBe('expired');
    expect(isLive(baseRow() as never)).toBe(false);
    expectDefaultInvariant();
  });

  it('terminates on a revoked EVENT even when the payload status has not flipped', async () => {
    // `terminal` is `eventType === 'subscription.revoked' || isPolarTerminal`.
    // The event name is load-bearing on its own: a revocation whose payload
    // status still reads `active` — out-of-order delivery, or Polar writing the
    // status after firing — would otherwise be read as a mere update and leave a
    // revoked customer fully entitled, billed by nobody and gated like a payer.
    const { service, limits } = seed(payingAccount());

    await service.handleEvent('subscription.revoked', subEvent('active'));

    expect(baseRow().providerStatus).toBe('expired');
    expect(baseRow().isDefault).toBe(false);
    expect(subRow().planCode).toBe('FREE');
    expect(limits.applyLimitsToAllWorkspaces).toHaveBeenCalledWith(
      'user-1',
      'FREE',
      {
        extraChannels: 0,
        extraMembers: 0,
        extraWorkspaces: 0,
        extraAiTokens: 0,
      },
    );
    expectDefaultInvariant();
  });

  it('terminates on a terminal STATUS even when the event is a plain update', async () => {
    // The other half of the same `||`. `incomplete_expired` is a checkout that
    // was never paid and can never complete; leaving it live keeps a
    // non-paying row holding the account's single `is_default` slot.
    const { service } = seed(payingAccount({ providerStatus: 'incomplete' }));

    await service.handleEvent(
      'subscription.updated',
      subEvent('incomplete_expired'),
    );

    expect(baseRow().providerStatus).toBe('expired');
    expect(baseRow().isDefault).toBe(false);
    expectDefaultInvariant();
  });

  it('runs revoke → rehome → email in that ORDER', async () => {
    // The order is the invariant, not merely that all three ran.
    //
    // `revokeBasePlan` sweeps EVERY Polar row of the account to `'expired'`, so
    // `rehomeDefault`'s liveness filter then rejects them all and only a
    // genuinely live row at ANOTHER provider can inherit. Running `rehomeDefault`
    // FIRST would hand the flag to a sibling row this same call is about to
    // kill — leaving a cutover account with zero live defaults while something
    // actively bills it, which is the double-billing path.
    //
    // The email is last because it is the only step that is not a billing
    // write: everything above it has to land even when the mail does not.
    const { service, steps } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'PRO', status: 'active' },
      ],
      provider_subscriptions: [
        ...payingAccount().provider_subscriptions,
        {
          id: 2,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'EXTRA_CHANNEL',
          providerSubscriptionId: POLAR_ADDON_SUB,
          providerStatus: 'active',
          isDefault: false,
          endsAt: null,
        },
      ],
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent('subscription.revoked', subEvent('canceled'));

    // The provider-side add-on cancel runs FIRST, before our own rows are
    // marked dead. Asserted by POSITION, not merely by having been called:
    // doing it after `revokeBasePlan` would leave rows reading `expired`
    // while Polar still billed them — a leak nothing would look for.
    expect(steps).toEqual(['cancel-addons-at-provider', 'revoke', 'email']);

    // And the sweep's EFFECT, which is what makes the order matter: the add-on
    // sibling was marked dead, so it could not have inherited the flag.
    expect(addonRow().providerStatus).toBe('expired');
    expect(addonRow().isDefault).toBe(false);
    expect(isLive(addonRow() as never)).toBe(false);
    // Nothing live anywhere, so the slot is FREE for a re-subscribe.
    expectDefaultInvariant();
  });

  it('the ORDER is what stops a dying Polar sibling inheriting is_default', async () => {
    // THIS TEST EXISTS BECAUSE THE SUITE DID NOT CATCH THE SWAP.
    //
    // Swapping `revokeBasePlan` and `rehomeDefault` in the service left all
    // 82 tests green. The test above asserts `steps` equals
    // `['revoke', 'email']` — `'rehome'` is not recorded at all, so the
    // sequence is blind to where rehome sits in it — and its scenario has no
    // heir to compete for the flag, so both orders produce the same result.
    //
    // The order only bites when a LIVE POLAR SIBLING exists. Revoke-first
    // marks that sibling `expired`, so `rehomeDefault`'s liveness filter
    // rejects it and the flag goes to the genuinely live Stripe row.
    // Rehome-first sees the sibling still `active` and hands it the flag —
    // and the sweep that follows immediately marks it dead, leaving the
    // account with ZERO defaults while Stripe actively bills it. That is the
    // double-billing path: `hasLiveBasePlan` answers false for a payer and
    // `plan-change.service.ts` opens a SECOND subscription.
    //
    // So the assertion is not "both ran" but WHICH row ended up holding the
    // flag — the only thing that distinguishes the two orders.
    const { service } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'PRO', status: 'active' },
      ],
      provider_subscriptions: [
        ...payingAccount().provider_subscriptions,
        // A live Polar sibling that is ALSO a BASE_PLAN, and that detail is
        // the whole test. `rehomeDefault` prefers an `itemType === 'BASE_PLAN'`
        // heir over anything else, so an add-on sibling here would lose to the
        // Stripe base plan under BOTH orders and the test would pass either
        // way — which is exactly how the first version of this test failed to
        // catch the swap. As a BASE_PLAN it is a genuine rival, and only the
        // ORDER decides whether it is still eligible when rehome looks.
        {
          id: 2,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'BASE_PLAN',
          providerSubscriptionId: 'polar_sub_sibling',
          providerStatus: 'active',
          isDefault: false,
          endsAt: null,
        },
        // The right heir: live, and at another provider, so the Polar sweep
        // cannot touch it.
        {
          id: 9,
          subscriptionId: 42,
          provider: 'stripe',
          itemType: 'BASE_PLAN',
          providerSubscriptionId: 'sub_stripe',
          providerStatus: 'active',
          isDefault: false,
          endsAt: null,
        },
      ],
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent('subscription.revoked', subEvent('canceled'));

    const stripeRow = providerRows().find((r) => r.provider === 'stripe');
    const polarSibling = providerRows().find((r) => r.id === 2);

    // The flag landed on the row that is actually still being billed.
    expect(stripeRow).toMatchObject({
      providerStatus: 'active',
      isDefault: true,
    });

    // ...and NOT on the Polar sibling, which this same call killed. This is
    // the assertion the swap fails: rehome-first gives it `isDefault: true`
    // and then expires it, so the account holds a default on a dead row.
    expect(polarSibling).toMatchObject({
      providerStatus: 'expired',
      isDefault: false,
    });
    expect(isLive(polarSibling as never)).toBe(false);

    // Exactly one default, and it is live. Both halves matter: rehome-first
    // leaves this count at ZERO once the sweep lands.
    const defaults = providerRows().filter((r) => r.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]?.provider).toBe('stripe');
    expectDefaultInvariant();
  });

  it('the sweep marks ALL provider rows expired, not only the one the event named', async () => {
    // `revokeBasePlan` is scoped to (subscription, provider) and nothing else.
    // An add-on row left alive after the base plan is revoked keeps granting
    // capacity nobody pays for AND keeps a live-looking Polar row on an account
    // Polar no longer bills.
    const { service } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'PRO', status: 'active' },
      ],
      provider_subscriptions: [
        ...payingAccount().provider_subscriptions,
        {
          id: 2,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'EXTRA_CHANNEL',
          providerSubscriptionId: POLAR_ADDON_SUB,
          providerStatus: 'active',
          isDefault: false,
          endsAt: null,
        },
        {
          id: 3,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'EXTRA_MEMBER',
          providerSubscriptionId: 'polar_sub_member_03',
          providerStatus: 'past_due',
          isDefault: false,
          endsAt: null,
        },
      ],
      subscription_items: [
        { id: 1, subscriptionId: 42, itemType: 'EXTRA_CHANNEL', quantity: 3 },
      ],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent('subscription.revoked', subEvent('canceled'));

    for (const row of providerRows()) {
      expect(row.providerStatus).toBe('expired');
      expect(isLive(row as never)).toBe(false);
    }
    // And the add-on bookkeeping the app reads for quantities is gone: leaving
    // it keeps granting capacity nobody pays for.
    expect(store.rowsOf('subscription_items')).toHaveLength(0);
    expectDefaultInvariant();
  });

  it('releases is_default in applyStatus ITSELF, before the sweep', async () => {
    // `revokeBasePlan` also clears the flag as it sweeps, which MASKS this
    // write — removing `patch.isDefault = false` from `applyStatus` leaves the
    // whole suite green otherwise. It matters because the flag must be released
    // BEFORE `rehomeDefault` looks for an heir, or the partial unique index
    // raises 23505 mid-webhook and Polar retries forever against a state that
    // can never converge.
    //
    // So the sweep is taken out of the picture: a provider row whose
    // `subscriptions` row is MISSING makes `revokeBasePlan` return before it
    // writes anything, leaving only `applyStatus`'s own patch to observe.
    const { service, limits } = seed({
      subscriptions: [],
      provider_subscriptions: payingAccount().provider_subscriptions,
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent('subscription.revoked', subEvent('canceled'));

    // Proof the sweep really did not run.
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
    // ...so this is `applyStatus`'s write and nothing else.
    expect(baseRow().isDefault).toBe(false);
    expect(baseRow().providerStatus).toBe('expired');
    expect(isLive(baseRow() as never)).toBe(false);
  });

  it('clears scheduled changes so a dead account does not act on them', async () => {
    const { service } = seed({
      subscriptions: [
        {
          id: 42,
          userId: 'user-1',
          planCode: 'PRO',
          status: 'active',
          cancelAtPeriodEnd: true,
          scheduledPlanCode: 'BASIC',
          scheduledChangeAt: new Date('2027-04-01T00:00:00.000Z'),
        },
      ],
      provider_subscriptions: payingAccount().provider_subscriptions,
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent('subscription.revoked', subEvent('canceled'));

    expect(subRow()).toMatchObject({
      planCode: 'FREE',
      status: 'canceled',
      cancelAtPeriodEnd: false,
      scheduledPlanCode: null,
      scheduledChangeAt: null,
    });
    expect(subRow().canceledAt).toBeInstanceOf(Date);
  });

  it('hands is_default to a live row at ANOTHER provider', async () => {
    // A cutover account can hold live rows elsewhere. A Polar plan lapsing
    // after the customer moved must not leave the account with ZERO defaults
    // while Stripe actively bills it — that reads as unbilled and lets
    // `plan-change.service.ts` open a second subscription.
    const { service } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'PRO', status: 'active' },
      ],
      provider_subscriptions: [
        ...payingAccount().provider_subscriptions,
        {
          id: 9,
          subscriptionId: 42,
          provider: 'stripe',
          itemType: 'BASE_PLAN',
          providerSubscriptionId: 'sub_stripe',
          providerStatus: 'active',
          isDefault: false,
          endsAt: null,
        },
      ],
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent('subscription.revoked', subEvent('canceled'));

    const stripeRow = providerRows().find((r) => r.provider === 'stripe');
    // Untouched by the Polar sweep, and now the account's default.
    expect(stripeRow).toMatchObject({
      providerStatus: 'active',
      isDefault: true,
    });
    expect(baseRow().isDefault).toBe(false);
    expectDefaultInvariant();
  });

  it('does NOT revive a row that is already terminal', async () => {
    // Ordering is not guaranteed. A late `active` that overtook a revocation
    // would otherwise restore the customer's limits and re-claim the
    // `is_default` slot a fresh signup elsewhere may already hold.
    //
    // The seeded status is one `isPolarTerminal` RECOGNISES, because the guard
    // is built from Polar's own vocabulary — see the test below for the word it
    // does not know.
    const { service, limits, emails } = seed(
      payingAccount({ providerStatus: 'canceled', isDefault: false }),
    );

    await service.handleEvent('subscription.updated', subEvent('active'));

    expect(baseRow().providerStatus).toBe('canceled');
    expect(baseRow().isDefault).toBe(false);
    // The early return happens before our own row is touched too.
    expect(subRow().status).toBe('active');
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
    expect(emails.planChanged).not.toHaveBeenCalled();
  });

  it('a row swept to the literal "expired" is NOT caught by the stale guard', async () => {
    // Documented, not aspirational: `isPolarTerminal` knows only Polar's own
    // three words, and `expired` is OURS — it is what `revokeBasePlan` sweeps
    // every row to. So the guard does not recognise an already-swept row, and a
    // late `active` falls straight through it and REVIVES the row.
    //
    // Two things keep that from being an outage, and this test pins both so a
    // refactor cannot remove them silently:
    //
    //  1. `wasLive` uses `isLive`, which DOES deny `expired`, so the
    //     plan-ended email is not sent a second time. That asymmetry is
    //     deliberate and called out in `applyStatus`'s own comment.
    //  2. The account's own row is what gates access, and a revoked account is
    //     already on FREE.
    //
    // If the guard is ever widened to deny `expired` too, this test is the one
    // that says so — and it should be changed deliberately, not by accident.
    const { service, emails } = seed(
      payingAccount({ providerStatus: 'expired', isDefault: false }),
    );
    store.rowsOf('subscriptions')[0].planCode = 'FREE';

    await service.handleEvent('subscription.updated', subEvent('active'));

    // The row IS revived — the guard did not fire.
    expect(baseRow().providerStatus).toBe('active');
    // But nobody was emailed about a plan ending, because `isLive` denied the
    // pre-event row.
    expect(emails.planChanged).not.toHaveBeenCalled();
  });

  it('a redelivered revocation is harmless and does not double-revoke', async () => {
    // The stale-event guard does NOT cover this: it only returns early when a
    // terminal ROW meets a NON-terminal EVENT, so a revocation arriving twice
    // runs the whole method both times.
    const { service } = seed(payingAccount());
    const event = subEvent('canceled', { endedAt: '2027-03-01T00:00:00.000Z' });

    await service.handleEvent('subscription.revoked', event);
    await service.handleEvent('subscription.revoked', event);

    expect(providerRows()).toHaveLength(1);
    expect(baseRow().providerStatus).toBe('expired');
    expect(subRow().planCode).toBe('FREE');
    expectDefaultInvariant();
  });
});

// ================================================= non-terminal statuses

describe('PolarWebhookService: statuses that do NOT end access', () => {
  it('past_due keeps the row live and the default flag', async () => {
    // A customer whose card we are still retrying is still a customer; Polar
    // dunning runs for days. Revoking here would cut off someone who is about
    // to pay.
    const { service, limits } = seed(payingAccount());

    await service.handleEvent('subscription.past_due', subEvent('past_due'));

    expect(subRow().status).toBe('past_due');
    expect(subRow().planCode).toBe('PRO');
    expect(baseRow().isDefault).toBe(true);
    expect(isLive(baseRow() as never)).toBe(true);
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
    expectDefaultInvariant();
  });

  it('paused keeps what the customer already paid for', async () => {
    // Polar supports pause/resume, which Lemon Squeezy does not. A paused row
    // KEEPS `is_default`: Polar is still this account's provider.
    const { service } = seed(payingAccount());

    await service.handleEvent('subscription.paused', subEvent('paused'));

    expect(subRow().status).toBe('paused');
    expect(subRow().planCode).toBe('PRO');
    expect(baseRow().isDefault).toBe(true);
    expect(isLive(baseRow() as never)).toBe(true);
    expectDefaultInvariant();
  });

  it('resumed returns the account to active', async () => {
    const { service } = seed(payingAccount({ providerStatus: 'paused' }));
    store.rowsOf('subscriptions')[0].status = 'paused';

    await service.handleEvent('subscription.resumed', subEvent('active'));

    expect(subRow().status).toBe('active');
    expect(baseRow().providerStatus).toBe('active');
    expectDefaultInvariant();
  });

  it('unpaid folds into past_due rather than revoking', async () => {
    // Dunning is exhausted, but Polar leaves the subscription in place. Our own
    // `past_due` handling and grace period own that decision, and revoking here
    // would bypass both.
    const { service, limits } = seed(payingAccount());

    await service.handleEvent('subscription.updated', subEvent('unpaid'));

    expect(subRow().status).toBe('past_due');
    expect(subRow().planCode).toBe('PRO');
    expect(isLive(baseRow() as never)).toBe(true);
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
    expectDefaultInvariant();
  });

  it('records the renewal date and the product the event carries', async () => {
    const { service } = seed(payingAccount());

    await service.handleEvent(
      'subscription.cycled',
      subEvent('active', {
        productId: 'prod_base_max',
        currentPeriodEnd: PERIOD_END,
      }),
    );

    expect(baseRow().renewsAt).toEqual(new Date(PERIOD_END));
    expect(baseRow().providerPriceId).toBe('prod_base_max');
    expect(subRow().currentPeriodEnd).toEqual(new Date(PERIOD_END));
  });
});

// ================================================= add-on isolation

describe('PolarWebhookService: an add-on is its own subscription', () => {
  /** A base plan plus one live add-on, each with its OWN Polar subscription id. */
  function withAddon(addonStatus = 'active') {
    return {
      subscriptions: [
        {
          id: 42,
          userId: 'user-1',
          planCode: 'PRO',
          status: 'active',
          cancelAtPeriodEnd: false,
        },
      ],
      provider_subscriptions: [
        ...payingAccount().provider_subscriptions,
        {
          id: 2,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'EXTRA_CHANNEL',
          providerSubscriptionId: POLAR_ADDON_SUB,
          providerPriceId: PRODUCT_CHANNEL,
          providerQuantity: 1,
          providerStatus: addonStatus,
          isDefault: false,
          endsAt: null,
        },
      ],
      subscription_items: [
        { id: 1, subscriptionId: 42, itemType: 'EXTRA_CHANNEL', quantity: 1 },
      ],
      workspace: [],
      workspace_usage: [],
    };
  }

  it('an add-on revocation does NOT move subscriptions.status', async () => {
    // Only the BASE_PLAN moves the ACCOUNT's status. At Polar an add-on is its
    // own subscription with its own lifecycle, so letting its events write
    // `subscriptions.status` would let ONE cancelled add-on mark the whole
    // account cancelled — and drop a paying customer to FREE.
    const { service } = seed(withAddon());

    await service.handleEvent(
      'subscription.revoked',
      subEvent('canceled', { id: POLAR_ADDON_SUB, productId: PRODUCT_CHANNEL }),
    );

    // The account is untouched by the add-on's death...
    expect(subRow().status).toBe('active');
    expect(subRow().canceledAt).toBeUndefined();
    // ...and `applyStatus` wrote nothing to our own row at all.
    expect(subRow().cancelAtPeriodEnd).toBe(false);
  });

  it('an add-on event never touches the base plan row', async () => {
    // `findTarget` keys on the Polar subscription id, and each row carries its
    // own. A lookup that matched the account rather than the id would apply an
    // add-on's status to the plan.
    const { service } = seed(withAddon());

    await service.handleEvent(
      'subscription.past_due',
      subEvent('past_due', {
        id: POLAR_ADDON_SUB,
        productId: PRODUCT_CHANNEL,
      }),
    );

    expect(addonRow().providerStatus).toBe('past_due');
    // The plan is untouched — including its status, which only BASE_PLAN moves.
    expect(baseRow().providerStatus).toBe('active');
    expect(subRow().status).toBe('active');
  });

  it('findTarget is NOT scoped to BASE_PLAN, so an add-on event finds its row', async () => {
    // Unlike Paddle's, where every row of an account shares one subscription
    // id and the base plan had to be named to pick one. Here each row has its
    // own id — and filtering on BASE_PLAN would make EVERY add-on's events find
    // nothing at all, so an add-on could never be updated or revoked and would
    // grant capacity forever, unpaid.
    const { service } = seed(withAddon());

    await service.handleEvent(
      'subscription.updated',
      subEvent('active', {
        id: POLAR_ADDON_SUB,
        productId: 'prod_extra_channel_v2',
      }),
    );

    // Proof the add-on row was actually located and written.
    expect(addonRow().providerPriceId).toBe('prod_extra_channel_v2');
    expect(baseRow().providerPriceId).toBe(PRODUCT_BASE);
  });

  it('an add-on revocation leaves the live base plan alone', async () => {
    // THIS TEST FOUND A REAL BUG, and it is the reason the add-on branch
    // exists in the service.
    //
    // Before the fix, `applyStatus` called `revokeBasePlan` for ANY terminal
    // row with no item-type check, and that sweep is scoped to
    // (subscriptionId, provider) only — see
    // `revoke-entitlements.util.ts:162-167`. So one revoked add-on marked
    // EVERY Polar row of the account `expired`, including a BASE_PLAN row
    // that was still active and still being billed.
    //
    // Three failures landed together:
    //   1. The paying customer's limits were reset to FREE, stripping their
    //      channels, seats, AI and storage while Polar still charged them.
    //   2. The account was left with ZERO `is_default` rows under a live
    //      subscription — the double-billing path, because
    //      `hasLiveBasePlan` answers false for a payer and
    //      `plan-change.service.ts` then opens a SECOND subscription.
    //   3. `subscriptions.planCode` stayed 'PRO' and `status` 'active',
    //      because only BASE_PLAN moves those, so the UI read "Pro, active"
    //      over FREE's limits.
    //
    // Polar is exposed to this where Paddle is not: `findTarget` here does
    // not filter `itemType`, because every Polar product is its own
    // subscription. Paddle's does filter, so its `target` is always the base
    // plan.
    const { service, limits } = seed(withAddon());

    await service.handleEvent(
      'subscription.revoked',
      subEvent('canceled', { id: POLAR_ADDON_SUB, productId: PRODUCT_CHANNEL }),
    );

    // The add-on's own row dies. That part was always right.
    expect(isLive(addonRow() as never)).toBe(false);
    expect(addonRow().isDefault).toBe(false);

    // The base plan is UNTOUCHED: still live, still billing, still default.
    expect(baseRow().providerStatus).toBe('active');
    expect(isLive(baseRow() as never)).toBe(true);
    expect(baseRow().isDefault).toBe(true);

    // The customer keeps their PLAN's limits. Asserted as an equality against
    // the surviving plan rather than as "not FREE": a "not FREE" assertion
    // would pass on any stale value, including one written before the event.
    // The add-on's own capacity is gone (extraChannels back to 0) because
    // that is what was actually cancelled.
    expect(limits.applyLimitsToAllWorkspaces).toHaveBeenCalledWith(
      'user-1',
      'PRO',
      {
        extraChannels: 0,
        extraMembers: 0,
        extraWorkspaces: 0,
        extraAiTokens: 0,
      },
    );

    // And it was never called with FREE — the specific regression.
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalledWith(
      'user-1',
      'FREE',
      expect.anything(),
    );

    // Our own row still reads as the paying Pro customer it is, and now that
    // agrees with the limits above rather than contradicting them.
    expect(subRow()).toMatchObject({ planCode: 'PRO', status: 'active' });

    // Exactly one default, on the live base plan.
    expectDefaultInvariant();
  });

  it('an add-on past_due sends no dunning notice', async () => {
    // `notifyPastDue` early-returns for a non-BASE_PLAN row: an extra channel
    // failing to bill is not "your subscription payment failed", and telling
    // the customer otherwise would read as their whole plan lapsing.
    const { service, alerts, emails } = seed(withAddon());

    await service.handleEvent(
      'subscription.past_due',
      subEvent('past_due', {
        id: POLAR_ADDON_SUB,
        productId: PRODUCT_CHANNEL,
      }),
    );

    expect(alerts.paymentFailed).not.toHaveBeenCalled();
    expect(emails.paymentFailed).not.toHaveBeenCalled();
  });

  it('ignores an event for a subscription we hold no row for', async () => {
    const { service } = seed(payingAccount());

    await service.handleEvent(
      'subscription.updated',
      subEvent('canceled', { id: 'polar_sub_unknown' }),
    );

    expect(baseRow().providerStatus).toBe('active');
    expect(subRow().planCode).toBe('PRO');
    expectDefaultInvariant();
  });
});

// ================================================= dunning

describe('PolarWebhookService: subscription.past_due is the only failed-payment signal', () => {
  it('sends the in-app ALERT and the EMAIL on past_due', async () => {
    // Polar has NO `order.payment_failed` event — a declined card surfaces only
    // as `subscription.past_due` — so this is the single place a failed payment
    // can be noticed. This exact call was once written-but-never-called dead
    // code on the Paddle path: a customer's card could fail, the provider could
    // exhaust its retries, and the subscription could be revoked with the
    // account dropping to FREE having been told NOTHING.
    //
    // The email is separate from the alert and is mandatory.
    // `payment-alerts.service` says so in its own words: the alert rings a bell
    // and is conditional on the user's `billing_alert` preference; the email is
    // not, because a customer whose card declined has to find out while they
    // are NOT logged in — the normal case during a dunning retry window.
    const { service, alerts, emails } = seed(payingAccount());

    await service.handleEvent(
      'subscription.past_due',
      subEvent('past_due', { amount: 2900, currency: 'USD' }),
    );

    expect(alerts.paymentFailed).toHaveBeenCalledTimes(1);
    expect(alerts.paymentFailed.mock.calls[0][0]).toMatchObject({
      userId: 'user-1',
      provider: 'polar',
      amountMinor: 2900,
      // Polar does not put the declined card in the payload, so the alert falls
      // back to the account's saved default rather than naming a card we are
      // guessing at.
      card: null,
      reason: null,
    });

    expect(emails.paymentFailed).toHaveBeenCalledTimes(1);
    expect(emails.paymentFailed.mock.calls[0][0]).toMatchObject({
      userId: 'user-1',
      // INTEGER CENTS throughout at Polar, unlike Paddle's decimal strings.
      amountCents: 2900,
      currency: 'usd',
      cardLast4: null,
      cardBrand: null,
    });
  });

  it('writes the status BEFORE the alert, so the row and wasPastDue agree', async () => {
    // The dunning notice runs after `applyStatus`. Sending it first would have
    // the alert's reading of the account and the row disagree about where the
    // account stands, and an alert service that re-reads the row would see the
    // OLD status.
    const { service, alerts } = seed(payingAccount());

    alerts.paymentFailed.mockImplementation(() => {
      // Observed from INSIDE the alert: by now the write must have landed.
      expect(subRow().status).toBe('past_due');
      return Promise.resolve(true);
    });

    await service.handleEvent('subscription.past_due', subEvent('past_due'));

    expect(alerts.paymentFailed).toHaveBeenCalledTimes(1);
  });

  it('keys the alert on the subscription AND the period, so one cycle alerts once', async () => {
    // Polar redelivers `past_due` through a dunning window that runs for days.
    // A key without the period would mute the NEXT cycle's genuine failure; a
    // key without the subscription would mute an add-on's.
    const { service, alerts } = seed(payingAccount());

    await service.handleEvent(
      'subscription.past_due',
      subEvent('past_due', { currentPeriodEnd: PERIOD_END }),
    );

    expect(alerts.paymentFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        alertKey: `polar:failed:${POLAR_SUB}:${new Date(PERIOD_END).getTime()}`,
      }),
    );
  });

  it('does not send a dunning notice on any other event', async () => {
    // The notice is bound to `subscription.past_due` alone. An `updated` that
    // merely CARRIES a past_due status is Polar restating a state we already
    // told the customer about, and alerting on it would email them on every
    // delivery of the same unchanged fact.
    const { service, alerts, emails } = seed(payingAccount());

    await service.handleEvent('subscription.updated', subEvent('past_due'));

    expect(subRow().status).toBe('past_due');
    expect(alerts.paymentFailed).not.toHaveBeenCalled();
    expect(emails.paymentFailed).not.toHaveBeenCalled();
  });

  it('still answers 2xx when the dunning alert or email throws', async () => {
    // A 500 here is a Polar retry of an event already applied — and TEN
    // consecutive failed events DISABLE the endpoint entirely.
    const { service, emails } = seed(payingAccount());
    emails.paymentFailed.mockRejectedValue(new Error('resend down'));

    await expect(
      service.handleEvent('subscription.past_due', subEvent('past_due')),
    ).resolves.toBeUndefined();

    // The billing write above it still landed.
    expect(subRow().status).toBe('past_due');
  });
});

// ================================================= the plan-ended email

describe('PolarWebhookService: the plan-ended email', () => {
  it('names the plan that ENDED, not the FREE it was just reset to', async () => {
    // `applyStatus` overwrites `plan_code` with 'FREE' while terminating, so a
    // naive read AFTER the write would mail the customer "your Free plan has
    // ended" — true of nothing and useless to them. `endedPlanCode` is captured
    // BEFORE that write for exactly this reason.
    const { service, emails } = seed(payingAccount());

    await service.handleEvent(
      'subscription.revoked',
      subEvent('canceled', { endedAt: '2027-03-01T00:00:00.000Z' }),
    );

    expect(emails.planChanged).toHaveBeenCalledTimes(1);
    expect(emails.planChanged.mock.calls[0][0]).toMatchObject({
      userId: 'user-1',
      kind: 'ended',
      toPlan: 'Free',
      // Both null on purpose: the plan is already over, so there is no next
      // charge and no end date still to come.
      nextCharge: null,
      endsOn: null,
      billed: null,
    });
    // `planName` is stubbed, so the assertion is on the CODE handed to it —
    // the one value the bug would have got wrong.
    expect(emails.planName).toHaveBeenCalledWith('PRO');
    // And the row really was reset, so the capture above was genuinely reading
    // a value the write then destroyed.
    expect(subRow().planCode).toBe('FREE');
  });

  it('reads wasLive BEFORE the writes that make it false', async () => {
    // `wasLive = isLive(target)` is read at the top of `applyStatus`. Moving it
    // after the writes would read the row the method just killed, so it would
    // be FALSE on every termination and the plan-ended email would never send
    // at all — a customer dropped to FREE with no notice.
    //
    // This test and the redelivery test below are the pair that pin it: this
    // one fails if `wasLive` is read too late (no email ever), that one fails
    // if the guard is dropped (two emails).
    const { service, emails } = seed(payingAccount());

    await service.handleEvent('subscription.revoked', subEvent('canceled'));

    expect(emails.planChanged).toHaveBeenCalledTimes(1);
    // The row it read is now dead, which is what makes the ordering matter.
    expect(isLive(baseRow() as never)).toBe(false);
  });

  it('emails ONCE for a terminal event delivered twice', async () => {
    // Polar delivers at-least-once. The stale-event guard does NOT cover this:
    // it only returns early when a terminal ROW meets a NON-terminal EVENT, so
    // a revocation arriving twice runs the whole method both times. `wasLive`
    // is the liveness of the row BEFORE this event, so a second delivery —
    // which finds a row the first one already killed — says nothing.
    const { service, emails } = seed(payingAccount());
    const event = subEvent('canceled', { endedAt: '2027-03-01T00:00:00.000Z' });

    await service.handleEvent('subscription.revoked', event);
    // The reset to FREE would MASK the guard under test — a second delivery
    // reading a FREE row is refused by the already-on-FREE check whether the
    // liveness guard exists or not. So the plan is put BACK, which is also the
    // real state a replay meets after a human repair, or after a resubscribe
    // that the replayed revocation then arrives behind.
    store.rowsOf('subscriptions')[0].planCode = 'PRO';
    await service.handleEvent('subscription.revoked', event);

    expect(emails.planChanged).toHaveBeenCalledTimes(1);
  });

  it('sends nothing for an account already on FREE', async () => {
    // Nothing ended. A never-paying account, or one an earlier delivery already
    // reset, has nothing to be told.
    const { service, emails } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'FREE', status: 'active' },
      ],
      provider_subscriptions: payingAccount().provider_subscriptions,
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent('subscription.revoked', subEvent('canceled'));

    expect(emails.planChanged).not.toHaveBeenCalled();
    // The billing writes still happened; only the email was suppressed.
    expect(baseRow().isDefault).toBe(false);
    expectDefaultInvariant();
  });

  it('sends nothing for an add-on ending', async () => {
    // An extra channel lapsing is not "your plan has ended".
    const { service, emails } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'PRO', status: 'active' },
      ],
      provider_subscriptions: [
        ...payingAccount().provider_subscriptions,
        {
          id: 2,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'EXTRA_CHANNEL',
          providerSubscriptionId: POLAR_ADDON_SUB,
          providerStatus: 'active',
          isDefault: false,
          endsAt: null,
        },
      ],
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent(
      'subscription.revoked',
      subEvent('canceled', { id: POLAR_ADDON_SUB, productId: PRODUCT_CHANNEL }),
    );

    expect(emails.planChanged).not.toHaveBeenCalled();
  });

  it('still answers 2xx when the plan-ended email throws, with every write applied', async () => {
    // The mail is LAST because it is the only step that is not a billing write:
    // everything above it has to land even when the mail does not. A dead mail
    // provider must not fail the webhook — Polar would retry an event whose
    // billing writes are already applied, and ten failures disable the
    // endpoint.
    const { service, emails } = seed(payingAccount());
    emails.planChanged.mockRejectedValue(new Error('resend down'));

    await expect(
      service.handleEvent('subscription.revoked', subEvent('canceled')),
    ).resolves.toBeUndefined();

    expect(subRow().planCode).toBe('FREE');
    expect(baseRow().isDefault).toBe(false);
    expect(baseRow().providerStatus).toBe('expired');
    expectDefaultInvariant();
  });
});

// ================================================= orders

describe('PolarWebhookService: order events', () => {
  it('reads the subscription from subscription_id, NOT data.id', async () => {
    // `data.id` on an order event is the ORDER's own id. Looking that up in the
    // subscription column silently matches nothing — so a real payment would
    // clear no dunning and alert nobody, and the failure is invisible.
    const { service, alerts } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'PRO', status: 'past_due' },
      ],
      provider_subscriptions: payingAccount().provider_subscriptions,
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent(
      'order.paid',
      orderEvent({ orderId: 'polar_order_7', subscriptionId: POLAR_SUB }),
    );

    expect(subRow().status).toBe('active');
    expect(alerts.paymentSucceeded).toHaveBeenCalledTimes(1);
  });

  it('recovers the account and reports it WAS past due', async () => {
    // `wasPastDue` is the recovery alert's evidence there was something to
    // recover from, and it must be read BEFORE the write that clears it.
    // Reading it after would make every recovery look like an ordinary renewal
    // and the customer would never be told their card went through.
    const { service, alerts } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'PRO', status: 'past_due' },
      ],
      provider_subscriptions: payingAccount().provider_subscriptions,
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent('order.paid', orderEvent());

    expect(subRow().status).toBe('active');
    expect(alerts.paymentSucceeded).toHaveBeenCalledWith(
      expect.objectContaining({
        wasPastDue: true,
        planCode: 'PRO',
        provider: 'polar',
        // `total_amount` is after discounts AND taxes: what the customer
        // actually paid. Polar exposes seven amount fields and the others
        // under-report.
        amountMinor: 2900,
      }),
    );
  });

  it('an ordinary renewal reports no dunning', async () => {
    const { service, alerts } = seed(payingAccount());

    await service.handleEvent('order.paid', orderEvent());

    expect(subRow().status).toBe('active');
    expect(alerts.paymentSucceeded).toHaveBeenCalledWith(
      expect.objectContaining({ wasPastDue: false }),
    );
  });

  it('keys the alert on the ORDER, so a redelivery alerts once', async () => {
    // Polar retries any non-2xx, and `billing_payment_alerts` claims this key
    // atomically. Without an order-scoped key a retry storm is an email storm.
    const { service, alerts } = seed(payingAccount());

    await service.handleEvent('order.paid', orderEvent({ orderId: 'ord_99' }));

    expect(alerts.paymentSucceeded).toHaveBeenCalledWith(
      expect.objectContaining({ alertKey: 'polar:paid:ord_99' }),
    );
  });

  it('an ADD-ON order paying does not make the account active', async () => {
    // Only the base plan clears the account's dunning: an add-on invoice
    // settling says nothing about whether the PLAN's card went through.
    const { service, alerts } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'PRO', status: 'past_due' },
      ],
      provider_subscriptions: [
        ...payingAccount().provider_subscriptions,
        {
          id: 2,
          subscriptionId: 42,
          provider: 'polar',
          itemType: 'EXTRA_CHANNEL',
          providerSubscriptionId: POLAR_ADDON_SUB,
          providerStatus: 'active',
          isDefault: false,
          endsAt: null,
        },
      ],
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent(
      'order.paid',
      orderEvent({ subscriptionId: POLAR_ADDON_SUB }),
    );

    expect(subRow().status).toBe('past_due');
    // The alert still goes out — the money was real — but it reports the
    // dunning it did NOT end.
    expect(alerts.paymentSucceeded).toHaveBeenCalledWith(
      expect.objectContaining({ wasPastDue: true }),
    );
  });

  it('order.refunded does not end the subscription and alerts nobody', async () => {
    // A refund is usually something we did on purpose, and
    // `payment-alerts.service` has no vocabulary for it: telling a customer
    // their refund "failed" would be worse than silence.
    const { service, alerts } = seed(payingAccount());

    await service.handleEvent(
      'order.refunded',
      orderEvent({ status: 'refunded' }),
    );

    expect(subRow().status).toBe('active');
    expect(subRow().planCode).toBe('PRO');
    expect(alerts.paymentSucceeded).not.toHaveBeenCalled();
    expect(alerts.paymentFailed).not.toHaveBeenCalled();
    expect(isLive(baseRow() as never)).toBe(true);
  });

  it('a refund on a past_due account does NOT clear the dunning', async () => {
    const { service } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'PRO', status: 'past_due' },
      ],
      provider_subscriptions: payingAccount().provider_subscriptions,
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });

    await service.handleEvent(
      'order.refunded',
      orderEvent({ status: 'refunded' }),
    );

    expect(subRow().status).toBe('past_due');
  });

  it('does NOT write the provider row status from an order event', async () => {
    // Order events carry no subscription status; `subscription.updated` follows
    // and is the authority for that. Writing one here would fight it — and an
    // order settling for a subscription Polar has already revoked would revive
    // a dead row.
    const { service } = seed(payingAccount({ providerStatus: 'past_due' }));

    await service.handleEvent('order.paid', orderEvent());

    expect(baseRow().providerStatus).toBe('past_due');
  });

  it('ignores an order with no subscription_id', async () => {
    // A one-off purchase with no subscription. Nothing here concerns it.
    const { service, alerts } = seed(payingAccount());

    await service.handleEvent(
      'order.paid',
      orderEvent({ subscriptionId: null }),
    );

    expect(alerts.paymentSucceeded).not.toHaveBeenCalled();
    expect(subRow().status).toBe('active');
  });

  it('ignores an order for a subscription we hold no row for', async () => {
    const { service, alerts } = seed(payingAccount());

    await service.handleEvent(
      'order.paid',
      orderEvent({ subscriptionId: 'polar_sub_unknown' }),
    );

    expect(alerts.paymentSucceeded).not.toHaveBeenCalled();
  });

  it('still answers 2xx when the payment alert throws', async () => {
    const { service, alerts } = seed({
      subscriptions: [
        { id: 42, userId: 'user-1', planCode: 'PRO', status: 'past_due' },
      ],
      provider_subscriptions: payingAccount().provider_subscriptions,
      subscription_items: [],
      workspace: [],
      workspace_usage: [],
    });
    alerts.paymentSucceeded.mockRejectedValue(new Error('smtp down'));

    await expect(
      service.handleEvent('order.paid', orderEvent()),
    ).resolves.toBeUndefined();

    // The recovery write above the alert still landed.
    expect(subRow().status).toBe('active');
  });
});

// ================================================= trials

describe('PolarWebhookService: trials', () => {
  // `trial_end` is not cosmetic. `TrialEndingCron` is its only reader and
  // filters on it (`> now` and `<= now + 3 days`), so a subscription that never
  // records one is invisible to the sweep: no warning mail, then a charge.
  // Nothing wrote this column on the Paddle path at all until review found it.

  it('records the trial end a trialing subscription reports', async () => {
    const { service } = seed(payingAccount({ providerStatus: 'trialing' }));

    await service.handleEvent(
      'subscription.updated',
      subEvent('trialing', { trialEnd: '2027-03-15T09:00:00.000Z' }),
    );

    expect(subRow().status).toBe('trialing');
    expect(subRow().trialEnd).toEqual(new Date('2027-03-15T09:00:00.000Z'));
  });

  it('records it on the creating event too', async () => {
    // A trial that starts at checkout arrives on the creating event. If only
    // `.updated` wrote the column, a trial shorter than Polar's next update
    // would end before anything recorded it.
    const { service } = seed(freshSignup([{ code: 'PRO' }]));

    await service.handleEvent(
      'subscription.created',
      subEvent('trialing', {
        trialEnd: '2027-03-15T09:00:00.000Z',
        metadata: { user_id: 'user-1', plan_code: 'PRO' },
      }),
    );

    expect(subRow().trialEnd).toEqual(new Date('2027-03-15T09:00:00.000Z'));
  });

  it('leaves a recorded trial end alone when a later event carries none', async () => {
    // Polar CLEARS `trial_end` once a trial is over, and `subscription.updated`
    // fires for reasons of its own. Clearing the column on an event that merely
    // omits it would erase the date before the sweep next ran — the same outage
    // by a different route.
    const account = payingAccount({ providerStatus: 'trialing' });
    account.subscriptions[0].trialEnd = new Date('2027-03-15T09:00:00.000Z');
    const { service } = seed(account);

    await service.handleEvent('subscription.updated', subEvent('active'));

    expect(subRow().trialEnd).toEqual(new Date('2027-03-15T09:00:00.000Z'));
  });

  it('trial_ended is TERMINAL and writes the literal expired', async () => {
    // A trial that lapsed WITHOUT converting. It will never become active on
    // its own, so leaving it live keeps a non-paying row holding the account's
    // single `is_default` slot — which is what makes a later real signup fail
    // with 23505 after the money has been taken.
    const { service, limits } = seed(
      payingAccount({ providerStatus: 'trialing' }),
    );
    store.rowsOf('subscriptions')[0].status = 'trialing';

    await service.handleEvent('subscription.updated', subEvent('trial_ended'));

    expect(baseRow().providerStatus).toBe('expired');
    expect(baseRow().isDefault).toBe(false);
    expect(subRow()).toMatchObject({ planCode: 'FREE', status: 'canceled' });
    expect(limits.applyLimitsToAllWorkspaces).toHaveBeenCalledWith(
      'user-1',
      'FREE',
      expect.anything(),
    );
    expectDefaultInvariant();
  });
});

// ================================================= malformed / unknown

describe('PolarWebhookService: malformed and unhandled deliveries', () => {
  it('ignores an event type it does not handle, without throwing', async () => {
    const { service } = seed(payingAccount());

    for (const eventType of [
      'customer.created',
      'checkout.created',
      'order.created',
      'benefit_grant.granted',
    ]) {
      await expect(
        service.handleEvent(eventType, { data: { id: 'x' } }),
      ).resolves.toBeUndefined();
    }

    expect(baseRow().providerStatus).toBe('active');
    expect(subRow().planCode).toBe('PRO');
  });

  it('ignores a subscription event with no id', async () => {
    const { service } = seed(payingAccount());

    await expect(
      service.handleEvent('subscription.revoked', { data: {} }),
    ).resolves.toBeUndefined();

    // Nothing was revoked on the strength of a payload naming no subscription.
    expect(baseRow().providerStatus).toBe('active');
    expect(subRow().planCode).toBe('PRO');
    expectDefaultInvariant();
  });

  it('survives an empty or missing payload', async () => {
    const { service } = seed(payingAccount());

    await expect(
      service.handleEvent('subscription.updated', undefined),
    ).resolves.toBeUndefined();
    await expect(
      service.handleEvent('subscription.updated', {}),
    ).resolves.toBeUndefined();
    await expect(
      service.handleEvent('order.paid', { data: null }),
    ).resolves.toBeUndefined();

    expect(baseRow().providerStatus).toBe('active');
  });

  it('there is no subscription.deleted: Polar has no such event', async () => {
    // Named explicitly because it is the shape a Stripe or Paddle habit
    // reaches for. An event that does not exist must not be routed as
    // terminal — and if it ever did arrive, it is unhandled, not a revocation.
    const { service, limits } = seed(payingAccount());

    await service.handleEvent('subscription.deleted', subEvent('canceled'));

    expect(baseRow().providerStatus).toBe('active');
    expect(baseRow().isDefault).toBe(true);
    expect(subRow().planCode).toBe('PRO');
    expect(limits.applyLimitsToAllWorkspaces).not.toHaveBeenCalled();
    expectDefaultInvariant();
  });
});

// ================================================= clock-sensitive

describe('PolarWebhookService: dates written on a pinned clock', () => {
  // The only tests that need a clock, and it is PINNED rather than written as a
  // literal: `isLive` compares `endsAt` against `Date.now()`, and a spec with a
  // hard-coded wall-clock date rots the moment real time passes it.
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(PINNED_NOW);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('falls back to NOW for an ended_at and canceled_at the payload omits', async () => {
    // A revocation must record WHEN even when Polar sends neither date: an
    // `endsAt` left null on a terminal row reads as "no end recorded", and a
    // `cancelled` row with no end date is judged LIVE by `isLive`.
    const { service } = seed(payingAccount());

    await service.handleEvent(
      'subscription.revoked',
      subEvent('canceled', { endedAt: null, canceledAt: null }),
    );

    expect(baseRow().endsAt).toEqual(PINNED_NOW);
    expect(subRow().canceledAt).toEqual(PINNED_NOW);
  });

  it('prefers ended_at over canceled_at, which are not the same field', async () => {
    // `ended_at` is a PAST FACT ("it did end"); `canceled_at` is when the
    // customer pressed cancel, which can be weeks earlier. Recording the latter
    // as the end would date the lapse to the cancellation and mis-order the
    // account's history.
    const { service } = seed(payingAccount());

    await service.handleEvent(
      'subscription.revoked',
      subEvent('canceled', {
        endedAt: '2027-03-01T00:00:00.000Z',
        canceledAt: '2027-02-10T00:00:00.000Z',
      }),
    );

    expect(baseRow().endsAt).toEqual(new Date('2027-03-01T00:00:00.000Z'));
  });

  it('falls back to current_period_end for a cancellation with no ends_at', async () => {
    // A cancelled-but-running subscription must record when access actually
    // stops. With neither date the row has no end at all, and a customer who
    // cancelled would keep their entitlements indefinitely.
    const { service } = seed(payingAccount());

    await service.handleEvent(
      'subscription.canceled',
      subEvent('active', {
        cancelAtPeriodEnd: true,
        endsAt: null,
        currentPeriodEnd: PERIOD_END,
      }),
    );

    expect(baseRow().endsAt).toEqual(new Date(PERIOD_END));
    // Still live: the end is in the future on the pinned clock.
    expect(isLive(baseRow() as never)).toBe(true);
    expectDefaultInvariant();
  });

  it('ignores an unparseable date rather than writing Invalid Date', async () => {
    // `new Date('nonsense')` is an Invalid Date, not a throw. Writing one into
    // a timestamp column makes every later comparison false, so a cron that
    // filters on it silently skips the row forever.
    const { service } = seed(payingAccount());

    await service.handleEvent(
      'subscription.updated',
      subEvent('active', {
        currentPeriodEnd: 'not-a-date',
        trialEnd: 'also-not-a-date',
      }),
    );

    expect(baseRow().renewsAt).toBeNull();
    expect(subRow().trialEnd).toBeUndefined();
    // `currentPeriodEnd` is written only when the date parses, so the column is
    // left as it was rather than clobbered with an invalid value.
    expect(subRow().currentPeriodEnd).toBeUndefined();
  });
});
