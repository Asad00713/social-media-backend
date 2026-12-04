import { Logger } from '@nestjs/common';
import { PolarAdapter, polarPortalPage } from './polar.adapter';
import { PolarValidationError } from './polar.client';
import { BillingDetailsRejectedError } from './payment-provider.interface';
import type { PolarOrder, PolarSubscription } from './polar.types';

/**
 * The `id` a drizzle `eq(column, value)` binds, so the update fake can land its
 * patch on the right row. Mirrors `paddle.adapter.spec.ts`.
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

/** One `provider_subscriptions` row, in the shape the adapter reads. */
interface Row {
  id: number;
  itemType: string;
  provider: string;
  providerSubscriptionId: string | null;
  providerCustomerId?: string | null;
  providerPriceId?: string | null;
  isDefault: boolean;
  providerQuantity?: number | null;
  providerStatus?: string | null;
  endsAt?: Date | null;
}

interface Options {
  /** What `rowsFor` finds. */
  rows?: Row[];
  /** What the `subscriptions` projection answers with. */
  account?: { userId: string; planCode: string } | null;
  /** What the `users` projection answers with. */
  email?: string;
  /** Replaces the whole PATCH fake, for failure-midway tests. */
  patch?: jest.Mock;
  /** Replaces the whole GET fake, for `resume` and profile tests. */
  get?: jest.Mock;
  /** Replaces the whole POST fake, for checkout/portal failure tests. */
  post?: jest.Mock;
  /** Replaces the customer-token PATCH fake, for billing-details tests. */
  patchAsCustomer?: jest.Mock;
}

/**
 * A PATCH recorded in flight: the path AND the body, in call order.
 *
 * Both halves matter and neither is enough alone. The path proves the fan-out
 * reached the right Polar subscription (there are four of them per account
 * here, not one shared id as at Paddle), and the body proves the intent —
 * `revoke` vs `cancel_at_period_end`, and which `proration_behavior` rides
 * along. Asserting only `toHaveBeenCalled()` would pass on a cancel that
 * revoked a customer with three paid weeks left.
 */
interface Call {
  path: string;
  body: any;
}

function makeAdapter(opts: Options = {}) {
  const rows = opts.rows ?? [];
  const account =
    opts.account === undefined
      ? { userId: 'u1', planCode: 'PRO' }
      : opts.account;
  const email = opts.email === undefined ? 'owner@example.com' : opts.email;

  /** Every `.set()` payload, in order, with the row id it landed on. */
  const updates: { id: unknown; set: Record<string, unknown> }[] = [];
  const selects: { keys: string[] | null }[] = [];

  /**
   * The select fake answers by PROJECTION, because this adapter (and the
   * `rehomeDefault` it calls) read four different things:
   *
   *  - unprojected          -> `provider_subscriptions` via `rowsFor`
   *  - `{userId, planCode}` -> `subscriptions` via `accountOf`
   *  - `{email}`            -> `users` via `emailFor`
   *  - a 7-key projection   -> `rehomeDefault`'s own sibling scan
   *
   * Keying on the projection is what keeps `accountOf` from being handed
   * provider rows, and it is also how `rehomeDefault` gets to run for real on
   * an immediate cancel rather than being stubbed out — the re-home is part of
   * the behaviour under test, not a collaborator.
   */
  const db = {
    select: jest.fn((projection?: Record<string, unknown>) => ({
      from: jest.fn(() => ({
        where: jest.fn(() => {
          const keys = projection ? Object.keys(projection) : null;
          selects.push({ keys });
          if (!keys) return Promise.resolve(rows);
          if (keys.includes('email')) {
            return Promise.resolve(email ? [{ email }] : [{}]);
          }
          if (keys.includes('planCode')) {
            return Promise.resolve(account ? [account] : []);
          }
          // `rehomeDefault`'s projection: it names `isDefault` and nothing
          // else here does.
          return Promise.resolve(rows);
        }),
      })),
    })),
    update: jest.fn(() => ({
      set: jest.fn((v: Record<string, unknown>) => ({
        where: jest.fn((cond: unknown) => {
          const id = boundId(cond);
          updates.push({ id, set: v });
          for (const row of rows) {
            if (row.id === id) Object.assign(row, v);
          }
          return Promise.resolve(undefined);
        }),
      })),
    })),
    insert: jest.fn(() => ({
      values: jest.fn(() => ({
        onConflictDoUpdate: jest.fn().mockResolvedValue(undefined),
      })),
    })),
  };

  const patches: Call[] = [];
  const posts: Call[] = [];
  const gets: string[] = [];

  const polar = {
    get:
      opts.get ??
      jest.fn((path: string) => {
        gets.push(path);
        if (path.startsWith('v1/orders/')) {
          return Promise.resolve({ items: [] });
        }
        if (path.startsWith('v1/subscriptions/')) {
          return Promise.resolve({ status: 'active' });
        }
        return Promise.resolve({});
      }),
    post:
      opts.post ??
      jest.fn((path: string, body: unknown) => {
        posts.push({ path, body });
        if (path === 'v1/checkouts/') {
          return Promise.resolve({
            id: 'co_1',
            url: 'https://buy.polar.test/co_1',
          });
        }
        if (path === 'v1/customer-sessions/') {
          return Promise.resolve({
            id: 'cs_1',
            token: 'tok',
            customer_portal_url: 'https://portal.polar.test/cs_1',
          });
        }
        return Promise.resolve({});
      }),
    patch:
      opts.patch ??
      jest.fn((path: string, body: unknown) => {
        patches.push({ path, body });
        return Promise.resolve({ id: 'sub_x', status: 'active' });
      }),
    patchAsCustomer: opts.patchAsCustomer ?? jest.fn().mockResolvedValue({}),
  };

  const catalogue = {
    resolveRef: jest.fn().mockResolvedValue('prod_resolved'),
    planName: jest.fn().mockResolvedValue('Pro'),
    addonName: jest.fn((t: string) =>
      t === 'EXTRA_CHANNEL' ? 'Extra Channel' : t,
    ),
  };

  const adapter = new PolarAdapter(
    db as never,
    polar as never,
    catalogue as never,
  );

  /** Ordered `[path, body]` of every PATCH, including a caller's own mock. */
  const patchCalls = (): Call[] =>
    polar.patch.mock.calls.map((c: unknown[]) => ({
      path: String(c[0]),
      body: c[1],
    }));
  const postCalls = (): Call[] =>
    polar.post.mock.calls.map((c: unknown[]) => ({
      path: String(c[0]),
      body: c[1],
    }));
  const getPaths = (): string[] =>
    polar.get.mock.calls.map((c: unknown[]) => String(c[0]));

  return {
    adapter,
    polar,
    catalogue,
    db,
    rows,
    updates,
    selects,
    patches,
    posts,
    gets,
    patchCalls,
    postCalls,
    getPaths,
  };
}

/** The base plan alone: the shape of an account with no add-ons. */
function baseOnly(): Row[] {
  return [
    {
      id: 1,
      itemType: 'BASE_PLAN',
      provider: 'polar',
      providerSubscriptionId: 'sub_base',
      providerCustomerId: 'cus_1',
      providerPriceId: 'prod_pro',
      isDefault: true,
    },
  ];
}

/**
 * A loaded account: Pro plus all four add-ons — FIVE separate Polar
 * subscriptions, because a Polar subscription carries exactly one product.
 * This is the shape that makes the fan-out observable at all.
 */
function fiveRows(): Row[] {
  return [
    {
      id: 1,
      itemType: 'BASE_PLAN',
      provider: 'polar',
      providerSubscriptionId: 'sub_base',
      providerCustomerId: 'cus_1',
      providerPriceId: 'prod_pro',
      isDefault: true,
    },
    {
      id: 2,
      itemType: 'EXTRA_CHANNEL',
      provider: 'polar',
      providerSubscriptionId: 'sub_channel',
      providerCustomerId: 'cus_1',
      providerPriceId: 'prod_channel',
      isDefault: false,
      providerQuantity: 4,
    },
    {
      id: 3,
      itemType: 'EXTRA_MEMBER',
      provider: 'polar',
      providerSubscriptionId: 'sub_member',
      providerCustomerId: 'cus_1',
      providerPriceId: 'prod_member',
      isDefault: false,
      providerQuantity: 2,
    },
    {
      id: 4,
      itemType: 'EXTRA_WORKSPACE',
      provider: 'polar',
      providerSubscriptionId: 'sub_workspace',
      providerCustomerId: 'cus_1',
      providerPriceId: 'prod_workspace',
      isDefault: false,
      providerQuantity: 1,
    },
    {
      id: 5,
      itemType: 'EXTRA_AI_TOKENS',
      provider: 'polar',
      providerSubscriptionId: 'sub_tokens',
      providerCustomerId: 'cus_1',
      providerPriceId: 'prod_tokens',
      isDefault: false,
      providerQuantity: 3,
    },
  ];
}

/**
 * `PROVIDER_ITEM_ORDER` expressed as the Polar ids `fiveRows` carries, so a
 * reordering of that constant — or a switch to the database's row order, or to
 * `Promise.all` — fails here rather than in production.
 */
const FAN_OUT_ORDER = [
  'sub_channel',
  'sub_member',
  'sub_workspace',
  'sub_tokens',
  'sub_base',
];

/** Silences the adapter's deliberate `logger.error` on the failure paths. */
function muteLogger() {
  return jest
    .spyOn(Logger.prototype, 'error')
    .mockImplementation(() => undefined);
}

describe('PolarAdapter', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('identifies itself as polar', () => {
    expect(makeAdapter().adapter.name).toBe('polar');
  });

  // -------------------------------------------------------------- checkout

  describe('createCheckout', () => {
    const OLD_FRONTEND = process.env.FRONTEND_URL;

    beforeEach(() => {
      process.env.FRONTEND_URL = 'https://app.test';
    });
    afterEach(() => {
      if (OLD_FRONTEND === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = OLD_FRONTEND;
    });

    it('opens a hosted checkout and returns its url', async () => {
      // Polar's `POST /v1/subscriptions/` creates FREE subscriptions only — its
      // own description says "For paid products, use the checkout flow" — so a
      // new paid plan can only begin here.
      const { adapter, postCalls } = makeAdapter();
      await expect(
        adapter.createCheckout('u1', 'PRO', 'ws-1'),
      ).resolves.toEqual({ url: 'https://buy.polar.test/co_1' });
      expect(postCalls()[0].path).toBe('v1/checkouts/');
    });

    it('sends `products` as a one-element LIST, not a `product_id`', async () => {
      // The shape most likely to be guessed wrong: `product_id` and
      // `product_price_id` exist on the checkout RESPONSE but are not accepted
      // on the request, and more than one id would turn a "subscribe to Pro"
      // button into a product chooser.
      const { adapter, postCalls } = makeAdapter();
      await adapter.createCheckout('u1', 'PRO', 'ws-1');
      const body = postCalls()[0].body;
      expect(body.products).toEqual(['prod_resolved']);
      expect(body).not.toHaveProperty('product_id');
      expect(body).not.toHaveProperty('product_price_id');
    });

    it('resolves the product from the catalogue for BASE_PLAN', async () => {
      // Not from the plan code directly: `provider_prices` is the only mapping,
      // and passing a plan code where Polar expects a product id is a 422 that
      // reads as "checkout is broken".
      const { adapter, catalogue } = makeAdapter();
      await adapter.createCheckout('u1', 'MAX', 'ws-1');
      expect(catalogue.resolveRef).toHaveBeenCalledWith(
        'polar',
        'MAX',
        'BASE_PLAN',
      );
    });

    it('names the USER ID as external_customer_id, never the email', async () => {
      // Polar's spec says `external_id` "can't be updated" once set. An email
      // there would be frozen at signup, so a customer who changed address
      // would be permanently unmatchable — and a second Polar customer record
      // would split one person's billing history in two.
      const { adapter, postCalls } = makeAdapter({
        email: 'owner@example.com',
      });
      await adapter.createCheckout('u1', 'PRO', 'ws-1');
      const body = postCalls()[0].body;
      expect(body.external_customer_id).toBe('u1');
      expect(body.external_customer_id).not.toBe('owner@example.com');
      // The email still rides along, as the billing contact.
      expect(body.customer_email).toBe('owner@example.com');
    });

    it('carries the workspace in metadata, for the webhook to read back', async () => {
      // The checkout is the ONLY place that knows which workspace asked for the
      // plan; Polar copies checkout metadata onto the order AND subscription,
      // so it rides through every renewal without a reverse lookup. Without
      // `item_type` the webhook defaults to BASE_PLAN.
      const { adapter, postCalls } = makeAdapter();
      await adapter.createCheckout('u1', 'PRO', 'ws-1');
      expect(postCalls()[0].body.metadata).toEqual({
        user_id: 'u1',
        workspace_id: 'ws-1',
        plan_code: 'PRO',
        item_type: 'BASE_PLAN',
      });
    });

    it('sends every metadata value as a STRING', async () => {
      // Polar's metadata values come back as `string | number | boolean`, so a
      // numeric id could return as either type and the webhook's read would
      // need to narrow twice. Sending strings makes it unambiguous.
      const { adapter, postCalls } = makeAdapter();
      await adapter.createCheckout('u1', 'PRO', 'ws-1');
      const metadata = postCalls()[0].body.metadata as Record<string, unknown>;
      for (const [key, value] of Object.entries(metadata)) {
        expect(typeof value).toBe(`string`);
        expect(key).toBeTruthy();
      }
    });

    it('sends the customer back to the workspace plans page', async () => {
      const { adapter, postCalls } = makeAdapter();
      await adapter.createCheckout('u1', 'PRO', 'ws-9');
      expect(postCalls()[0].body.success_url).toBe(
        'https://app.test/w/ws-9/settings/plans' +
          '?checkout=success&checkout_id={CHECKOUT_ID}',
      );
    });

    it('keeps `{CHECKOUT_ID}` as a LITERAL for Polar to substitute', async () => {
      // It is a template token Polar replaces, not an interpolation bug: a
      // tidy-up that replaced it with a real value, or dropped it, would leave
      // `plans-shell.tsx` unable to name the checkout it is polling for.
      const { adapter, postCalls } = makeAdapter();
      await adapter.createCheckout('u1', 'PRO', 'ws-9');
      const url = String(postCalls()[0].body.success_url);
      expect(url).toContain('checkout_id={CHECKOUT_ID}');
      expect(url).not.toContain('undefined');
    });

    it('uses the same ?checkout=success param as every other adapter', async () => {
      // `plans-shell.tsx` keys its success toast and its poll-until-the-plan-
      // flips on this param, so all providers must agree.
      const { adapter, postCalls } = makeAdapter();
      await adapter.createCheckout('u1', 'PRO', 'ws-9');
      const url = String(postCalls()[0].body.success_url);
      expect(url).toContain('?checkout=success');
      expect(url).toContain('/settings/plans');
    });

    it('returns a signup-flow checkout to the onboarding plan step', async () => {
      // Not under /w/:workspaceId: the app keeps an un-onboarded user out of
      // workspace routes, so a /w/... return would bounce and drop the param.
      const { adapter, postCalls } = makeAdapter();
      await adapter.createCheckout('u1', 'PRO', 'ws-9', {
        returnTo: 'onboarding',
      });
      expect((postCalls()[0].body as { success_url: string }).success_url).toBe(
        'https://app.test/onboarding/plan' +
          '?checkout=success&checkout_id={CHECKOUT_ID}',
      );
    });

    it('treats an explicit billing return like the default', async () => {
      const { adapter, postCalls } = makeAdapter();
      await adapter.createCheckout('u1', 'PRO', 'ws-9', {
        returnTo: 'billing',
      });
      expect(
        String((postCalls()[0].body as { success_url: string }).success_url),
      ).toContain('/w/ws-9/settings/plans');
    });

    it('falls back to localhost when FRONTEND_URL is unset', async () => {
      delete process.env.FRONTEND_URL;
      const { adapter, postCalls } = makeAdapter();
      await adapter.createCheckout('u1', 'PRO', 'ws-9');
      expect(postCalls()[0].body.success_url).toBe(
        'http://localhost:3001/w/ws-9/settings/plans' +
          '?checkout=success&checkout_id={CHECKOUT_ID}',
      );
    });

    it('writes NO provider_subscriptions row yet', async () => {
      // There is no subscription id to write: Polar mints one when the customer
      // pays and tells us by webhook. A row written here would hold a CHECKOUT
      // id in a column every other call treats as a subscription id.
      const { adapter, db } = makeAdapter();
      await adapter.createCheckout('u1', 'PRO', 'ws-1');
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it('refuses when Polar returns no checkout url', async () => {
      // An empty string here would send the customer to a blank page instead of
      // telling them the checkout could not be opened.
      const logged = muteLogger();
      const { adapter } = makeAdapter({
        post: jest.fn().mockResolvedValue({ id: 'co_broken' }),
      });
      await expect(adapter.createCheckout('u1', 'PRO', 'ws-1')).rejects.toThrow(
        /did not return a checkout url/i,
      );
      expect(logged).toHaveBeenCalled();
    });

    it('refuses a user with no email, before calling Polar', async () => {
      // Polar needs an email on a checkout to bill anyone, and a 422 from their
      // API says far less than this does.
      const { adapter, postCalls } = makeAdapter({ email: '' });
      await expect(adapter.createCheckout('u1', 'PRO', 'ws-1')).rejects.toThrow(
        /no email/i,
      );
      expect(postCalls()).toEqual([]);
    });
  });

  // ------------------------------------------------------------------ plan

  describe('changePlan', () => {
    it('swaps the product on the BASE_PLAN subscription only', async () => {
      // One product per subscription means the add-ons are untouched by
      // construction — they are different Polar subscriptions entirely, so
      // there is no items array to accidentally overwrite.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.changePlan(1, 'MAX', 'up');

      expect(patchCalls()).toHaveLength(1);
      expect(patchCalls()[0].path).toBe('v1/subscriptions/sub_base');
      expect(patchCalls()[0].body.product_id).toBe('prod_resolved');
    });

    it('charges the rest of the period on an UPGRADE', async () => {
      // Move to Pro on the 15th of a monthly cycle and roughly half the
      // difference is collected now, which is what the plan UI promises.
      // `invoice` is the value that raises that invoice immediately.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.changePlan(1, 'MAX', 'up');
      expect(patchCalls()[0].body.proration_behavior).toBe('invoice');
    });

    it('bills NOTHING on a DOWNGRADE', async () => {
      // `plan-change.service.ts` swaps the product now but keeps the customer
      // on the old plan until `currentPeriodEnd`. `prorate` here would credit
      // back half a month they go on using in full — and at Polar that credit
      // lands in a BALANCE that is never returned to the card automatically.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.changePlan(1, 'BASIC', 'down');
      expect(patchCalls()[0].body.proration_behavior).toBe('next_period');
    });

    it('always states a proration_behavior, never omitting it', async () => {
      // The field is OPTIONAL at Polar and that is the trap: "If not provided,
      // will use the default organization setting" — a dashboard toggle outside
      // this repo that someone could flip and silently change how real
      // customers are billed mid-cycle.
      for (const direction of ['up', 'down'] as const) {
        const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
        await adapter.changePlan(1, 'MAX', direction);
        expect(patchCalls()[0].body).toHaveProperty('proration_behavior');
        expect(patchCalls()[0].body.proration_behavior).toEqual(
          expect.any(String),
        );
      }
    });

    it('records the new product on our own row', async () => {
      // Our row is what `changePlan` reads next time to decide whether the
      // account is already on the target; leaving it stale makes the next
      // change a no-op for a plan the customer never got.
      const { adapter, updates } = makeAdapter({ rows: fiveRows() });
      await adapter.changePlan(1, 'MAX', 'up');
      expect(updates).toHaveLength(1);
      expect(updates[0].id).toBe(1);
      expect(updates[0].set).toMatchObject({
        providerPriceId: 'prod_resolved',
      });
    });

    it('does NOT record the new product on a downgrade, which Polar defers', async () => {
      // Proven against the sandbox: PATCH with `proration_behavior:
      // 'next_period'` returns 200 but keeps billing the OLD product and
      // records the swap as a `pending_update` with `applies_at` at the period
      // end. Writing `providerPriceId` now would make our row claim a product
      // Polar is not billing yet, and the guard above (`providerPriceId ===
      // newProductId`) reads that same column — so a customer whose BASIC
      // downgrade is still pending would have a SECOND request to BASIC
      // silently no-op, and the real `subscription.updated` writes the true
      // product anyway when the period turns over.
      const { adapter, patchCalls, updates } = makeAdapter({
        rows: fiveRows(),
      });
      await adapter.changePlan(1, 'BASIC', 'down');

      // The provider call still happens: the downgrade IS scheduled at Polar.
      // (The `next_period` behaviour itself is asserted by 'bills NOTHING on
      // a DOWNGRADE' above; what THIS test owns is the row write.)
      expect(patchCalls()).toHaveLength(1);
      // Our row is left alone for the webhook to write.
      expect(updates).toEqual([]);
    });

    it('does nothing when the account is already on the target product', async () => {
      // A no-op PATCH would raise a proration of zero and emit a
      // `subscription.updated` for a change that did not happen.
      const rows = fiveRows();
      rows[0].providerPriceId = 'prod_resolved';
      const { adapter, patchCalls, updates } = makeAdapter({ rows });
      await adapter.changePlan(1, 'PRO', 'up');
      expect(patchCalls()).toEqual([]);
      expect(updates).toEqual([]);
    });

    it('refuses when the account has no polar BASE_PLAN row', async () => {
      const { adapter, patchCalls } = makeAdapter({
        rows: [
          {
            id: 2,
            itemType: 'EXTRA_CHANNEL',
            provider: 'polar',
            providerSubscriptionId: 'sub_channel',
            isDefault: false,
          },
        ],
      });
      await expect(adapter.changePlan(1, 'MAX', 'up')).rejects.toThrow(
        /no polar BASE_PLAN/i,
      );
      expect(patchCalls()).toEqual([]);
    });

    it('does not act on a BASE_PLAN row belonging to another provider', async () => {
      // During a migration window two rows can legitimately share an itemType.
      // Picking by itemType alone would hand a Stripe subscription id to a
      // Polar PATCH — which 404s at best, and at worst names a real Polar
      // subscription belonging to somebody else.
      const { adapter, patchCalls } = makeAdapter({
        rows: [
          {
            id: 7,
            itemType: 'BASE_PLAN',
            provider: 'stripe',
            providerSubscriptionId: 'sub_stripe_1',
            providerPriceId: 'price_stripe',
            isDefault: true,
          },
        ],
      });
      await expect(adapter.changePlan(1, 'MAX', 'up')).rejects.toThrow(
        /no polar BASE_PLAN/i,
      );
      expect(patchCalls()).toEqual([]);
    });

    it('refuses when the row carries no Polar subscription id', async () => {
      const rows = baseOnly();
      rows[0].providerSubscriptionId = null;
      const { adapter, patchCalls } = makeAdapter({ rows });
      await expect(adapter.changePlan(1, 'MAX', 'up')).rejects.toThrow(
        /no Polar subscription to change/,
      );
      expect(patchCalls()).toEqual([]);
    });
  });

  // --------------------------------------------------------------- add-ons

  describe('purchaseAddon', () => {
    it('needs a hosted checkout for an add-on the account does not hold', async () => {
      // Established exhaustively, not assumed: `POST /v1/subscriptions/` says
      // in its own description that it "only allows to create subscription on
      // free products. For paid products, use the checkout flow", and
      // `payment_method_id` appears as an input in exactly one schema in the
      // whole API (`OrderFinalize`). So there is no off-session way to charge a
      // saved card for a new add-on.
      const { adapter } = makeAdapter({ rows: baseOnly() });
      await expect(
        adapter.purchaseAddon(1, 'EXTRA_CHANNEL', 2),
      ).resolves.toEqual({
        status: 'checkout_required',
        url: 'https://buy.polar.test/co_1',
      });
    });

    it('asks for the units up front on that checkout', async () => {
      // Buying three channels must open a checkout for three, not for one that
      // then needs a second PATCH the customer never authorised.
      const { adapter, postCalls } = makeAdapter({ rows: baseOnly() });
      await adapter.purchaseAddon(1, 'EXTRA_CHANNEL', 3);
      expect(postCalls()[0].body.units).toBe(3);
      expect(postCalls()[0].body.products).toEqual(['prod_resolved']);
    });

    it('disables trials and discount codes on an add-on checkout', async () => {
      // Both default to TRUE at Polar. An operator attaching a trial to an
      // add-on product in the dashboard would hand out paid capacity for free,
      // and a public launch promo could be pasted onto an add-on and stacked on
      // top of the tier price.
      const { adapter, postCalls } = makeAdapter({ rows: baseOnly() });
      await adapter.purchaseAddon(1, 'EXTRA_CHANNEL', 2);
      expect(postCalls()[0].body.allow_trial).toBe(false);
      expect(postCalls()[0].body.allow_discount_codes).toBe(false);
    });

    it('tells the webhook this is an ADD-ON, not a plan', async () => {
      // Without `item_type` the webhook's `createRowFromCheckout` defaults to
      // BASE_PLAN, and the add-on's product id would overwrite the account's
      // plan row — the customer would appear to be on a plan called "Extra
      // Channel".
      const { adapter, postCalls } = makeAdapter({ rows: baseOnly() });
      await adapter.purchaseAddon(1, 'EXTRA_MEMBER', 2);
      expect(postCalls()[0].body.metadata).toEqual({
        user_id: 'u1',
        subscription_id: '1',
        plan_code: 'PRO',
        item_type: 'EXTRA_MEMBER',
      });
    });

    it('sends NO success_url on an add-on checkout', async () => {
      // `/settings/plans` exists only nested under `/w/:workspaceId`, and this
      // path has no workspace to name — `purchaseAddon` resolves the account
      // from `subscriptions`, which holds a user and a plan but no workspace.
      // A guessed workspace would 404 the customer after they had paid.
      const { adapter, postCalls } = makeAdapter({ rows: baseOnly() });
      await adapter.purchaseAddon(1, 'EXTRA_CHANNEL', 2);
      expect(postCalls()[0].body).not.toHaveProperty('success_url');
    });

    it('resolves the add-on product for the account’s OWN plan', async () => {
      // Add-on pricing is per plan: `provider_prices` is keyed on
      // (provider, planCode, itemType), so resolving against the wrong plan
      // code bills a Pro customer at Basic rates or 400s outright.
      const { adapter, catalogue } = makeAdapter({
        rows: baseOnly(),
        account: { userId: 'u1', planCode: 'MAX' },
      });
      await adapter.purchaseAddon(1, 'EXTRA_CHANNEL', 2);
      expect(catalogue.resolveRef).toHaveBeenCalledWith(
        'polar',
        'MAX',
        'EXTRA_CHANNEL',
      );
    });

    it('raises the units instead when the account ALREADY holds the add-on', async () => {
      // Without this branch a customer buying a 5th channel would end up with
      // TWO EXTRA_CHANNEL subscriptions, both billing, and only one recorded in
      // `provider_subscriptions`.
      const { adapter, patchCalls, postCalls } = makeAdapter({
        rows: fiveRows(),
      });
      await expect(
        adapter.purchaseAddon(1, 'EXTRA_CHANNEL', 5),
      ).resolves.toEqual({ status: 'completed', quantity: 5 });

      // No second checkout, and the existing subscription is the one patched.
      expect(postCalls()).toEqual([]);
      expect(patchCalls()).toHaveLength(1);
      expect(patchCalls()[0].path).toBe('v1/subscriptions/sub_channel');
      expect(patchCalls()[0].body.units).toBe(5);
    });

    it('opens a checkout when the row exists but carries no Polar id', async () => {
      // A row written by a webhook that never saw a subscription id — or an
      // abandoned checkout — has nothing to PATCH. Delegating to
      // `changeAddonQuantity` there would throw where a checkout is the right
      // answer.
      const rows = fiveRows();
      rows[1].providerSubscriptionId = null;
      const { adapter, postCalls } = makeAdapter({ rows });
      await expect(
        adapter.purchaseAddon(1, 'EXTRA_CHANNEL', 2),
      ).resolves.toMatchObject({ status: 'checkout_required' });
      expect(postCalls()).toHaveLength(1);
    });

    it('refuses when Polar returns no checkout url for an add-on', async () => {
      const logged = muteLogger();
      const { adapter } = makeAdapter({
        rows: baseOnly(),
        post: jest.fn().mockResolvedValue({ id: 'co_broken' }),
      });
      await expect(
        adapter.purchaseAddon(1, 'EXTRA_CHANNEL', 2),
      ).rejects.toThrow(/did not return a checkout url/i);
      expect(logged).toHaveBeenCalled();
    });

    it('refuses when the account does not exist', async () => {
      const { adapter, postCalls } = makeAdapter({
        rows: baseOnly(),
        account: null,
      });
      await expect(
        adapter.purchaseAddon(1, 'EXTRA_CHANNEL', 2),
      ).rejects.toThrow(/does not exist/);
      expect(postCalls()).toEqual([]);
    });
  });

  describe('changeAddonQuantity', () => {
    it('sets the units ABSOLUTELY, not as a delta', async () => {
      // The schema's negative minimum is a codegen artefact of a bare 32-bit
      // int, not an invitation to send a difference. Sending `+1` to go from 4
      // to 5 would bill one unit and leave the customer with one channel.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 9);
      expect(patchCalls()).toHaveLength(1);
      expect(patchCalls()[0].path).toBe('v1/subscriptions/sub_channel');
      expect(patchCalls()[0].body.units).toBe(9);
    });

    it('charges the rest of the period when the units go UP', async () => {
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 9);
      expect(patchCalls()[0].body.proration_behavior).toBe('invoice');
    });

    it('bills NOTHING when the units go DOWN', async () => {
      // ⚠ `invoice` or `prorate` on a decrease issues the credit to the
      // customer's POLAR BALANCE, which is never returned to the card
      // automatically — a refund is the only route back. So a customer dropping
      // from 4 channels to 2 would be credited for a month they go on using,
      // and the money would sit in a balance nobody reconciles.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 2);
      expect(patchCalls()[0].body.proration_behavior).toBe('next_period');
    });

    it('reads the direction from the quantity WE recorded', async () => {
      // Not from the new value's sign, and not from a live read: one call
      // serves both directions, and the recorded quantity is the only thing
      // that says which way this one goes. Seeded at 2 so going to 3 is
      // unambiguously a raise and going to 1 unambiguously a cut.
      const up = makeAdapter({ rows: fiveRows() });
      await up.adapter.changeAddonQuantity(1, 'EXTRA_MEMBER', 3);
      expect(up.patchCalls()[0].body.proration_behavior).toBe('invoice');

      const down = makeAdapter({ rows: fiveRows() });
      await down.adapter.changeAddonQuantity(1, 'EXTRA_MEMBER', 1);
      expect(down.patchCalls()[0].body.proration_behavior).toBe('next_period');
    });

    it('treats an UNKNOWN previous quantity as a raise', async () => {
      // `quantity > undefined` is always false, so a row written before this
      // column was tracked would read as a cut and stop invoicing an upgrade.
      // Billing for capacity the customer now has is recoverable; silently not
      // billing for it is not.
      const rows = fiveRows();
      delete rows[1].providerQuantity;
      const { adapter, patchCalls } = makeAdapter({ rows });
      await adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 3);
      expect(patchCalls()[0].body.proration_behavior).toBe('invoice');
    });

    it('treats a NULL previous quantity as a raise too', async () => {
      // The column is nullable, so `null` is the shape a real row takes — and
      // `typeof null === 'object'`, not `'number'`, which is what keeps it on
      // the raise branch rather than comparing against it.
      const rows = fiveRows();
      rows[1].providerQuantity = null;
      const { adapter, patchCalls } = makeAdapter({ rows });
      await adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 3);
      expect(patchCalls()[0].body.proration_behavior).toBe('invoice');
    });

    it('no-ops when the units are already what we recorded', async () => {
      // Polar would accept the PATCH and emit a `subscription.updated` for a
      // change that did not happen — and every webhook listener would re-run on
      // it.
      const { adapter, patchCalls, updates } = makeAdapter({
        rows: fiveRows(),
      });
      await adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 4);
      expect(patchCalls()).toEqual([]);
      expect(updates).toEqual([]);
    });

    it('records the new quantity on our own row', async () => {
      // The quantity our row reports must follow what we just told Polar to
      // charge for, or the next direction read is made against a stale number
      // and bills the wrong way.
      const { adapter, updates } = makeAdapter({ rows: fiveRows() });
      await adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 9);
      expect(updates).toHaveLength(1);
      expect(updates[0].id).toBe(2);
      expect(updates[0].set).toMatchObject({ providerQuantity: 9 });
    });

    it('does NOT record a LOWERED quantity, because Polar defers the cut', async () => {
      // THE MONEY BUG THIS GUARDS.
      //
      // `PRORATION_DOWN` is `next_period`: the PATCH returns 200, Polar keeps
      // billing the OLD units, and the new number waits in
      // `pending_update.units` until `applies_at`. Writing the lower number
      // here made our row claim a quantity Polar was not billing yet — and
      // `providerQuantity` is the ONLY thing the direction read above uses, so
      // the NEXT raise would be computed against a number too low and billed
      // as a CUT. A cut bills nothing, so the customer would get the capacity
      // for free.
      //
      // The webhook records it instead, from Polar's own `units`, on the
      // renewal that actually applies the change.
      const { adapter, patchCalls, updates } = makeAdapter({
        rows: fiveRows(),
      });
      await adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 2);

      // The intent still reached Polar.
      expect(patchCalls()).toHaveLength(1);
      expect((patchCalls()[0].body as { units: number }).units).toBe(2);

      // But our row did not move.
      expect(updates).toEqual([]);
    });

    it('prefers the units POLAR confirms on a raise over our argument', async () => {
      // A raise applies immediately, so the 200's `units` is the provider's
      // own record of the fact. Taking it from the response rather than from
      // the argument means a Polar-side clamp cannot leave our row claiming
      // capacity nobody is billed for.
      const { adapter, updates, polar } = makeAdapter({ rows: fiveRows() });
      polar.patch.mockResolvedValue({ status: 'active', units: 7 });

      await adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 9);

      expect(updates).toHaveLength(1);
      expect(updates[0].set).toMatchObject({ providerQuantity: 7 });
    });

    it('rejects a quantity below 1, before calling Polar', async () => {
      // `units: 0` is not "remove": at Polar it is a subscription billing for
      // nothing, which still renews and still holds a row. `removeAddon` is the
      // way to stop billing.
      const { adapter, patchCalls, updates } = makeAdapter({
        rows: fiveRows(),
      });
      await expect(
        adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 0),
      ).rejects.toThrow(/at least 1 unit/);
      expect(patchCalls()).toEqual([]);
      expect(updates).toEqual([]);
    });

    it('rejects a NEGATIVE quantity', async () => {
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await expect(
        adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', -3),
      ).rejects.toThrow(/at least 1 unit/);
      expect(patchCalls()).toEqual([]);
    });

    it('rejects NaN rather than sending it', async () => {
      // Written as `!(quantity >= 1)` rather than `quantity < 1` precisely so
      // NaN fails the guard: `NaN < 1` is FALSE, so the naive spelling would
      // let `units: null` through to Polar after a bad parse upstream.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await expect(
        adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', Number.NaN),
      ).rejects.toThrow(/at least 1 unit/);
      expect(patchCalls()).toEqual([]);
    });

    it('refuses when the account has no such add-on', async () => {
      const { adapter } = makeAdapter({ rows: baseOnly() });
      await expect(
        adapter.changeAddonQuantity(1, 'EXTRA_CHANNEL', 2),
      ).rejects.toThrow(/EXTRA_CHANNEL/);
    });
  });

  describe('removeAddon', () => {
    it('cancels the add-on’s OWN subscription at the period end', async () => {
      // An add-on IS a whole subscription here, so removing it cancels that
      // subscription rather than editing a line item. `cancel_at_period_end`
      // rather than `revoke`: the month was bought and it runs to the end,
      // which is Stripe's behaviour and the industry default — and it is
      // reversible, so a customer who changes their mind inside the period
      // needs no new checkout and no new card entry.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.removeAddon(1, 'EXTRA_CHANNEL');
      expect(patchCalls()).toHaveLength(1);
      expect(patchCalls()[0]).toEqual({
        path: 'v1/subscriptions/sub_channel',
        body: { cancel_at_period_end: true },
      });
    });

    it('does NOT revoke, and does not touch the other subscriptions', async () => {
      // `revoke: true` would end access the customer has already paid for, and
      // a fan-out here would cancel the plan along with one add-on.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.removeAddon(1, 'EXTRA_CHANNEL');
      expect(patchCalls()[0].body).not.toHaveProperty('revoke');
      expect(patchCalls().map((c) => c.path)).toEqual([
        'v1/subscriptions/sub_channel',
      ]);
    });

    it('records POLAR’S OWN status, NOT a mapped `canceled`', async () => {
      // A Polar cancellation at period end leaves the status `active`.
      // Overwriting it with a terminal word here would read as revoked
      // everywhere downstream: `isPolarTerminal('canceled')` is true, so the
      // add-on the customer has paid for and can still use would be treated as
      // gone — and its row would stop being eligible to hold `is_default`.
      const { adapter, updates } = makeAdapter({
        rows: fiveRows(),
        patch: jest.fn().mockResolvedValue({
          id: 'sub_channel',
          status: 'active',
          current_period_end: '2026-12-31T00:00:00Z',
        } satisfies Partial<PolarSubscription>),
      });
      await adapter.removeAddon(1, 'EXTRA_CHANNEL');
      expect(updates).toHaveLength(1);
      expect(updates[0].id).toBe(2);
      expect(updates[0].set).toMatchObject({ providerStatus: 'active' });
      expect(updates[0].set.providerStatus).not.toBe('canceled');
    });

    it('records when access actually ends, preferring ends_at', async () => {
      // `ends_at` is the future intent and `current_period_end` the fallback.
      // Both are carried so a sweeper can tell when the row stops mattering
      // without a live read.
      const { adapter, updates } = makeAdapter({
        rows: fiveRows(),
        patch: jest.fn().mockResolvedValue({
          status: 'active',
          ends_at: '2026-12-25T00:00:00Z',
          current_period_end: '2026-12-31T00:00:00Z',
        }),
      });
      await adapter.removeAddon(1, 'EXTRA_CHANNEL');
      expect(updates[0].set.endsAt).toEqual(new Date('2026-12-25T00:00:00Z'));
    });

    it('falls back to current_period_end when ends_at is absent', async () => {
      const { adapter, updates } = makeAdapter({
        rows: fiveRows(),
        patch: jest.fn().mockResolvedValue({
          status: 'active',
          current_period_end: '2026-12-31T00:00:00Z',
        }),
      });
      await adapter.removeAddon(1, 'EXTRA_CHANNEL');
      expect(updates[0].set.endsAt).toEqual(new Date('2026-12-31T00:00:00Z'));
    });

    it('records cancel_scheduled when Polar returns no status at all', async () => {
      // A 200 with an unparseable body must not write `undefined` into a status
      // column the liveness deny-list reads — an unrecognised status there
      // fails OPEN and reads as still billing.
      const { adapter, updates } = makeAdapter({
        rows: fiveRows(),
        patch: jest.fn().mockResolvedValue({}),
      });
      await adapter.removeAddon(1, 'EXTRA_CHANNEL');
      expect(updates[0].set).toMatchObject({
        providerStatus: 'cancel_scheduled',
        endsAt: null,
      });
    });

    it('refuses when the account has no such add-on', async () => {
      const { adapter, patchCalls } = makeAdapter({ rows: baseOnly() });
      await expect(adapter.removeAddon(1, 'EXTRA_CHANNEL')).rejects.toThrow(
        /EXTRA_CHANNEL/,
      );
      expect(patchCalls()).toEqual([]);
    });

    it('refuses when the row carries no Polar subscription id', async () => {
      const rows = fiveRows();
      rows[1].providerSubscriptionId = null;
      const { adapter } = makeAdapter({ rows });
      await expect(adapter.removeAddon(1, 'EXTRA_CHANNEL')).rejects.toThrow(
        /no Polar subscription to stop billing for/,
      );
    });
  });

  // ---------------------------------------------------- cancel/pause/resume

  describe('cancel', () => {
    it('cancels every one of the five subscriptions at the period end', async () => {
      // Five rows, five Polar subscriptions, five calls — the fan-out Paddle
      // does not need because every Paddle row shares one subscription id.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.cancel(1, true);
      expect(patchCalls()).toHaveLength(5);
      for (const call of patchCalls()) {
        expect(call.body).toEqual({ cancel_at_period_end: true });
      }
    });

    it('cancels the base plan LAST, in PROVIDER_ITEM_ORDER', async () => {
      // Load-bearing. If the fan-out breaks midway the customer must still hold
      // the plan that runs their service; cancelling it first and then failing
      // would end their access while the add-ons carried on billing. Asserting
      // the WHOLE order, not just the last element, so a reshuffle of
      // `PROVIDER_ITEM_ORDER` — or a switch to the database's row order — is
      // visible here.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.cancel(1, true);
      expect(patchCalls().map((c) => c.path)).toEqual(
        FAN_OUT_ORDER.map((id) => `v1/subscriptions/${id}`),
      );
    });

    it('revokes immediately when atPeriodEnd is false', async () => {
      // Genuinely different operations at Polar, and conflating them is the
      // classic integration bug: a scheduled cancellation that revoked would
      // cut off a customer who has paid for three more weeks.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.cancel(1, false);
      expect(patchCalls()).toHaveLength(5);
      for (const call of patchCalls()) {
        expect(call.body).toEqual({ revoke: true });
        expect(call.body).not.toHaveProperty('cancel_at_period_end');
      }
    });

    it('leaves the base plan alive when an add-on cancel fails midway', async () => {
      // The whole reason BASE_PLAN is last. The error propagates untouched so
      // the caller sees a failure rather than a false success.
      const failing = jest
        .fn()
        .mockResolvedValueOnce({ status: 'active' })
        .mockRejectedValueOnce(new Error('polar 500'));
      const { adapter, patchCalls } = makeAdapter({
        rows: fiveRows(),
        patch: failing,
      });

      await expect(adapter.cancel(1, true)).rejects.toThrow('polar 500');
      expect(patchCalls().map((c) => c.path)).not.toContain(
        'v1/subscriptions/sub_base',
      );
    });

    it('records each cancel as it happens, NOT batched to the end', async () => {
      // A break midway must leave the rows telling the truth about which
      // subscriptions were actually cancelled — one written, not five, and not
      // zero. Batching to the end leaves every row wrong the moment a later
      // call throws, and reconciliation has nothing to repair from.
      const failing = jest
        .fn()
        .mockResolvedValueOnce({ status: 'active' })
        .mockRejectedValueOnce(new Error('polar 500'));
      const { adapter, updates } = makeAdapter({
        rows: fiveRows(),
        patch: failing,
      });

      await expect(adapter.cancel(1, true)).rejects.toThrow();
      expect(updates).toHaveLength(1);
      // And on the row that actually succeeded: EXTRA_CHANNEL, id 2, first in
      // `PROVIDER_ITEM_ORDER`.
      expect(updates[0].id).toBe(2);
    });

    it('a SCHEDULED cancel KEEPS is_default — it is still billing', async () => {
      // Until the period ends the account is still Polar's, so handing the slot
      // away would make `hasLiveBasePlan` answer false for a paying customer
      // and route their next change through the FREE->paid branch — a SECOND
      // live subscription on a card already being charged.
      const { adapter, updates, rows } = makeAdapter({ rows: fiveRows() });
      await adapter.cancel(1, true);
      for (const update of updates) {
        expect(update.set).not.toHaveProperty('isDefault');
      }
      expect(rows[0].isDefault).toBe(true);
    });

    it('an IMMEDIATE cancel RELEASES is_default on every row', async () => {
      // The single slot the partial unique index allows must be free for
      // whatever bills this account next; without that the account reads as
      // paying while nothing bills it, and a fresh signup raises 23505 AFTER
      // the money has been taken.
      const { adapter, updates } = makeAdapter({ rows: fiveRows() });
      await adapter.cancel(1, false);
      const fanOut = updates.slice(0, 5);
      for (const update of fanOut) {
        expect(update.set).toMatchObject({ isDefault: false });
      }
    });

    it('records the status Polar returned, falling back by intent', async () => {
      // A 200 with no status must not write `undefined`, and the fallback has
      // to differ by intent: a scheduled cancel is not canceled yet.
      const scheduled = makeAdapter({
        rows: fiveRows(),
        patch: jest.fn().mockResolvedValue({}),
      });
      await scheduled.adapter.cancel(1, true);
      expect(scheduled.updates[0].set).toMatchObject({
        providerStatus: 'cancel_scheduled',
      });

      const immediate = makeAdapter({
        rows: fiveRows(),
        patch: jest.fn().mockResolvedValue({}),
      });
      await immediate.adapter.cancel(1, false);
      expect(immediate.updates[0].set).toMatchObject({
        providerStatus: 'canceled',
      });
    });

    it('keeps renewsAt only for a scheduled cancel', async () => {
      // A revoked subscription has no next renewal; leaving a future
      // `renews_at` on it shows a cancelled account as renewing.
      const scheduled = makeAdapter({
        rows: fiveRows(),
        patch: jest.fn().mockResolvedValue({
          status: 'active',
          current_period_end: '2026-12-31T00:00:00Z',
        }),
      });
      await scheduled.adapter.cancel(1, true);
      expect(scheduled.updates[0].set).toMatchObject({
        renewsAt: new Date('2026-12-31T00:00:00Z'),
        endsAt: null,
      });

      const immediate = makeAdapter({
        rows: fiveRows(),
        patch: jest.fn().mockResolvedValue({
          status: 'canceled',
          current_period_end: '2026-12-31T00:00:00Z',
        }),
      });
      await immediate.adapter.cancel(1, false);
      expect(immediate.updates[0].set).toMatchObject({ renewsAt: null });
      expect(immediate.updates[0].set.endsAt).toBeInstanceOf(Date);
    });

    it('re-homes is_default onto a live row at ANOTHER provider', async () => {
      // `is_default` names the provider billing THE ACCOUNT, not one row. An
      // account mid-cutover with a live row elsewhere must hand the flag over
      // rather than be left with NONE: zero defaults makes `hasLiveBasePlan`
      // answer false for a demonstrably-charged customer, and
      // `plan-change.service.ts` then routes their next change through the
      // FREE->paid branch — a SECOND live subscription on a card already being
      // charged.
      //
      // The surviving row is an ADD-ON here rather than another provider's
      // base plan, because two BASE_PLAN rows on one account hit the
      // cross-provider defect documented in the two `it.failing` cases below.
      const rows: Row[] = [
        ...baseOnly(),
        {
          id: 9,
          itemType: 'EXTRA_CHANNEL',
          provider: 'polar',
          providerSubscriptionId: null,
          providerStatus: 'active',
          isDefault: false,
        },
      ];
      const { adapter, updates } = makeAdapter({ rows });

      await adapter.cancel(1, false);

      // The base-plan row released it first, then the live add-on claimed it —
      // release-then-claim, never both at once, or the partial unique index
      // `provider_subscriptions_one_default_idx` raises 23505 mid-cancel.
      expect(updates.map((u) => [u.id, u.set.isDefault])).toEqual([
        [1, false],
        [9, true],
      ]);
    });

    it('does NOT re-home on a scheduled cancel', async () => {
      // Nothing was released, so there is no slot to fill — and moving the flag
      // off a row that is still billing would misname the provider charging the
      // card.
      const rows: Row[] = [
        ...baseOnly(),
        {
          id: 9,
          itemType: 'EXTRA_CHANNEL',
          provider: 'polar',
          providerSubscriptionId: null,
          providerStatus: 'active',
          isDefault: false,
        },
      ];
      const { adapter, updates } = makeAdapter({ rows });

      await adapter.cancel(1, true);

      expect(updates.map((u) => u.id)).toEqual([1]);
      expect(updates[0].set).not.toHaveProperty('isDefault');
    });

    /**
     * KNOWN DEFECT, asserted rather than described.
     *
     * `cancel` builds its `byType` map over EVERY row `rowsFor` returns,
     * without the `provider === 'polar'` filter that `eachRow` — the private
     * helper `pause` and `resume` share — does apply. `new Map` keeps the LAST
     * entry for a duplicate key, so on an account mid-cutover that holds two
     * BASE_PLAN rows the Stripe row wins the slot and this adapter PATCHes a
     * STRIPE subscription id against the Polar API, then writes Polar's answer
     * onto the Stripe row. The real Polar subscription is never cancelled and
     * goes on billing.
     *
     * Left as `it.failing` deliberately: it passes today BECAUSE the defect is
     * present, and it flips to a hard failure the moment the one-line filter is
     * added — which is the signal to delete the `.failing` and keep the
     * assertion. Written this way rather than as a comment because the matching
     * cross-provider guard already exists on `changePlan`, `findRow` and
     * `eachRow`, so the omission reads as an oversight that a future reader
     * would otherwise re-introduce.
     */
    it.failing(
      'cancels the POLAR subscription, not another provider’s, when both hold a BASE_PLAN',
      async () => {
        const rows: Row[] = [
          ...baseOnly(),
          {
            id: 9,
            itemType: 'BASE_PLAN',
            provider: 'stripe',
            providerSubscriptionId: 'sub_stripe_live',
            providerStatus: 'active',
            isDefault: false,
          },
        ];
        const { adapter, patchCalls } = makeAdapter({ rows });

        await adapter.cancel(1, true);

        expect(patchCalls().map((c) => c.path)).toEqual([
          'v1/subscriptions/sub_base',
        ]);
      },
    );

    it.failing(
      'writes the cancel onto the POLAR row, not another provider’s',
      async () => {
        const rows: Row[] = [
          ...baseOnly(),
          {
            id: 9,
            itemType: 'BASE_PLAN',
            provider: 'stripe',
            providerSubscriptionId: 'sub_stripe_live',
            providerStatus: 'active',
            isDefault: false,
          },
        ];
        const { adapter, updates } = makeAdapter({ rows });

        await adapter.cancel(1, true);

        expect(updates.map((u) => u.id)).toEqual([1]);
      },
    );

    it('re-homes AFTER the status writes, not before', async () => {
      // Order is load-bearing in both directions: the caller must have already
      // released the flag (or the claim raises 23505 against the partial unique
      // index), and already written the statuses (or a row about to die still
      // looks live and the flag lands on a corpse).
      //
      // What this account actually produces is worth stating plainly, because
      // it is NOT "nothing is claimed": `isLive` is a DENY-LIST over
      // `expired`/`canceled`/Stripe-terminals, and `cancel` records the status
      // POLAR RETURNED. A revoke that answers `active` — as Polar's PATCH does
      // when the body echoes pre-revoke state — therefore leaves all five rows
      // reading live, so the heir search finds the first non-excluded one
      // (EXTRA_CHANNEL, id 2) and parks the flag there. That is the documented
      // add-on fallback, and it is only reached because the status write
      // happened FIRST; the sixth write landing LAST is the whole observable.
      const { adapter, updates } = makeAdapter({ rows: fiveRows() });
      await adapter.cancel(1, false);

      expect(updates.map((u) => u.id)).toEqual([2, 3, 4, 5, 1, 2]);
      // The fan-out released the flag on every row before anything claimed it.
      for (const update of updates.slice(0, 5)) {
        expect(update.set).toMatchObject({ isDefault: false });
      }
      expect(updates[5].set).toMatchObject({ isDefault: true });
    });

    it('skips a row with no Polar subscription id rather than calling with null', async () => {
      // `v1/subscriptions/null` is a 404 that would abort the whole fan-out and
      // leave the plan cancelled or not depending on where the hole sat.
      const rows = fiveRows();
      rows[1].providerSubscriptionId = null;
      const { adapter, patchCalls } = makeAdapter({ rows });
      await adapter.cancel(1, true);
      expect(patchCalls().map((c) => c.path)).toEqual([
        'v1/subscriptions/sub_member',
        'v1/subscriptions/sub_workspace',
        'v1/subscriptions/sub_tokens',
        'v1/subscriptions/sub_base',
      ]);
    });

    it('refuses a subscription with no provider rows at all', async () => {
      const { adapter, patchCalls } = makeAdapter({ rows: [] });
      await expect(adapter.cancel(1, true)).rejects.toThrow(/no provider rows/);
      expect(patchCalls()).toEqual([]);
    });
  });

  describe('cancelAddonsAtProvider', () => {
    it('revokes EVERY add-on and leaves the base plan alone', async () => {
      // THE LEAK THIS CLOSES.
      //
      // At Polar an add-on IS its own subscription. A revocation that
      // originates AT POLAR — dunning after a card fails, the common case —
      // ends only the base plan, and `revokeBasePlan` then marks our add-on
      // rows `expired`. So the app stops showing them while Polar goes on
      // charging monthly, with no in-app route left to stop it.
      //
      // The base plan is skipped because the event that triggered this is
      // the base plan already ending.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });

      await adapter.cancelAddonsAtProvider(1);

      const paths = patchCalls().map((c) => c.path);
      expect(paths).toEqual([
        'v1/subscriptions/sub_channel',
        'v1/subscriptions/sub_member',
        'v1/subscriptions/sub_workspace',
        'v1/subscriptions/sub_tokens',
      ]);
      expect(paths).not.toContain('v1/subscriptions/sub_base');
    });

    it('revokes NOW rather than at the period end', async () => {
      // `cancel_at_period_end` would keep billing them for a period the base
      // plan no longer covers. There is no period left to run out.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });

      await adapter.cancelAddonsAtProvider(1);

      for (const call of patchCalls()) {
        expect(call.body).toEqual({ revoke: true });
      }
    });

    it('NEVER THROWS when Polar rejects one, and still tries the rest', async () => {
      // THE CONTRACT, and the reason this method exists separately from
      // `cancel()`. The caller is a webhook handler running after Polar has
      // already moved the money, and `PolarClient` throws on ANY non-2xx —
      // including the 404 an add-on that is already gone returns. A throw here
      // would become a webhook 500; Polar retries that five times and
      // disables the endpoint after ten consecutive failures, which would
      // take billing down for every customer on the shared endpoint.
      const { adapter, polar, patchCalls } = makeAdapter({ rows: fiveRows() });
      polar.patch.mockRejectedValueOnce(new Error('404 Not Found'));

      await expect(adapter.cancelAddonsAtProvider(1)).resolves.toBeUndefined();

      // The first one failed; the other three were still attempted.
      expect(patchCalls()).toHaveLength(4);
    });

    it('does not throw when the account has NO provider rows', async () => {
      // `rowsFor` throws a BadRequestException on an empty result. Inside a
      // webhook that would be a 500 for an account that simply has nothing to
      // cancel.
      const { adapter, patchCalls } = makeAdapter({ rows: [] });

      await expect(adapter.cancelAddonsAtProvider(1)).resolves.toBeUndefined();
      expect(patchCalls()).toEqual([]);
    });

    it('skips rows of ANOTHER provider and rows with no provider id', async () => {
      // A cutover account can hold a live row elsewhere; revoking it here
      // would cancel a subscription this provider does not own. A row with no
      // provider id has nothing to call.
      const rows = fiveRows();
      rows[1].provider = 'paddle';
      rows[2].providerSubscriptionId = null;
      const { adapter, patchCalls } = makeAdapter({ rows });

      await adapter.cancelAddonsAtProvider(1);

      expect(patchCalls().map((c) => c.path)).toEqual([
        'v1/subscriptions/sub_workspace',
        'v1/subscriptions/sub_tokens',
      ]);
    });
  });

  describe('pause', () => {
    it('pauses at the period end, for EVERY subscription on the account', async () => {
      // Pausing only the base plan would leave the add-ons billing a customer
      // who is using nothing. Period-end only because Polar has no "pause now"
      // — which also means someone who pauses keeps what they already paid for.
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.pause(1);
      expect(patchCalls()).toHaveLength(5);
      for (const call of patchCalls()) {
        expect(call.body).toEqual({ pause_at_period_end: true });
      }
    });

    it('pauses the base plan LAST', async () => {
      const { adapter, patchCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.pause(1);
      expect(patchCalls().map((c) => c.path)).toEqual(
        FAN_OUT_ORDER.map((id) => `v1/subscriptions/${id}`),
      );
    });

    it('records each pause as it happens', async () => {
      const failing = jest
        .fn()
        .mockResolvedValueOnce({ status: 'active' })
        .mockRejectedValueOnce(new Error('polar 500'));
      const { adapter, updates } = makeAdapter({
        rows: fiveRows(),
        patch: failing,
      });
      await expect(adapter.pause(1)).rejects.toThrow('polar 500');
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        id: 2,
        set: { providerStatus: 'active' },
      });
    });

    it('ignores rows belonging to other providers', async () => {
      // Pausing an account must not PATCH a Stripe subscription id at Polar.
      const rows: Row[] = [
        ...baseOnly(),
        {
          id: 9,
          itemType: 'EXTRA_CHANNEL',
          provider: 'stripe',
          providerSubscriptionId: 'sub_stripe_1',
          isDefault: false,
        },
      ];
      const { adapter, patchCalls } = makeAdapter({ rows });
      await adapter.pause(1);
      expect(patchCalls().map((c) => c.path)).toEqual([
        'v1/subscriptions/sub_base',
      ]);
    });
  });

  describe('resume', () => {
    it('CANCELS a merely-scheduled pause, which costs nothing', async () => {
      // The point of the method. Polar's `resume` "starts a new billing period
      // and charges the customer", so using it on a pause that has not landed
      // yet would bill someone who is still inside a period they have paid for.
      // `pause_at_period_end: false` is the free undo.
      const { adapter, patchCalls } = makeAdapter({
        rows: baseOnly(),
        get: jest.fn().mockResolvedValue({
          id: 'sub_base',
          status: 'active',
          pause_at_period_end: true,
        } satisfies Partial<PolarSubscription>),
      });

      await adapter.resume(1);

      expect(patchCalls()).toHaveLength(1);
      expect(patchCalls()[0]).toEqual({
        path: 'v1/subscriptions/sub_base',
        body: { pause_at_period_end: false },
      });
      // Nothing was charged: `resume` never went out.
      expect(patchCalls()[0].body).not.toHaveProperty('resume');
    });

    it('RESUMES a subscription that is actually paused', async () => {
      // Here the pause has landed, the period is over, and resuming is the only
      // way back — it charges, and that is correct.
      const { adapter, patchCalls } = makeAdapter({
        rows: baseOnly(),
        get: jest.fn().mockResolvedValue({
          id: 'sub_base',
          status: 'paused',
          pause_at_period_end: true,
        }),
      });

      await adapter.resume(1);

      expect(patchCalls()[0]).toEqual({
        path: 'v1/subscriptions/sub_base',
        body: { resume: true },
      });
    });

    it('READS the live state before choosing, per row', async () => {
      // Our own row does not carry `pause_at_period_end`, so the branch cannot
      // be decided from the database. A read per row, not one read reused: two
      // of an account's subscriptions can genuinely be in different states if
      // an earlier fan-out broke midway.
      const get = jest.fn((path: string) =>
        Promise.resolve(
          path === 'v1/subscriptions/sub_channel'
            ? { status: 'paused' }
            : { status: 'active', pause_at_period_end: true },
        ),
      );
      const { adapter, patchCalls, getPaths } = makeAdapter({
        rows: fiveRows(),
        get,
      });

      await adapter.resume(1);

      expect(getPaths()).toEqual(
        FAN_OUT_ORDER.map((id) => `v1/subscriptions/${id}`),
      );
      // The paused one is resumed; the rest only have their pause cancelled.
      expect(patchCalls()[0].body).toEqual({ resume: true });
      for (const call of patchCalls().slice(1)) {
        expect(call.body).toEqual({ pause_at_period_end: false });
      }
    });

    it('RESUMES when neither flag is set, rather than doing nothing', async () => {
      // A subscription that is active with no pause pending is already where
      // the caller wants it, but `resume` is reached only from an explicit user
      // action — answering with a no-op would leave the UI claiming it resumed
      // something it never touched. Polar accepts a redundant resume.
      const { adapter, patchCalls } = makeAdapter({
        rows: baseOnly(),
        get: jest.fn().mockResolvedValue({ status: 'active' }),
      });
      await adapter.resume(1);
      expect(patchCalls()[0].body).toEqual({ resume: true });
    });

    it('records the status each resume returned', async () => {
      const { adapter, updates } = makeAdapter({
        rows: baseOnly(),
        get: jest.fn().mockResolvedValue({ status: 'paused' }),
        patch: jest.fn().mockResolvedValue({ status: 'active' }),
      });
      await adapter.resume(1);
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        id: 1,
        set: { providerStatus: 'active' },
      });
    });
  });

  // ------------------------------------------- portal, invoices, profile

  describe('polarPortalPage', () => {
    it('swaps the overview for the named page and keeps the token', () => {
      expect(
        polarPortalPage(
          'https://polar.sh/acme/portal/overview?customer_session_token=t',
          'settings',
        ),
      ).toBe('https://polar.sh/acme/portal/settings?customer_session_token=t');
    });

    it('adds the page to a bare portal root', () => {
      expect(
        polarPortalPage(
          'https://polar.sh/acme/portal?customer_session_token=t',
          'settings',
        ),
      ).toBe('https://polar.sh/acme/portal/settings?customer_session_token=t');
    });

    it('leaves any other shape, and junk, untouched', () => {
      expect(
        polarPortalPage('https://portal.polar.test/cs_1', 'settings'),
      ).toBe('https://portal.polar.test/cs_1');
      expect(polarPortalPage('not a url', 'settings')).toBe('not a url');
    });
  });

  describe('createPortalLink', () => {
    it('mints a customer session and returns its PORTAL url', async () => {
      // `customer_portal_url`, NOT `url` — the checkout response uses `url`,
      // and reading the wrong field here returns undefined, which surfaces as a
      // blank page rather than an error.
      const { adapter, postCalls } = makeAdapter({ rows: fiveRows() });
      await expect(adapter.createPortalLink(1, 'portal')).resolves.toEqual({
        url: 'https://portal.polar.test/cs_1',
      });
      expect(postCalls()[0].path).toBe('v1/customer-sessions/');
    });

    it('names the recorded Polar customer when there is one', async () => {
      const { adapter, postCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.createPortalLink(1, 'portal');
      expect(postCalls()[0].body).toEqual({ customer_id: 'cus_1' });
    });

    it('falls back to our own user id when no customer is recorded', async () => {
      // Polar exposes the `external_customer_id` family precisely so a mapping
      // table is not needed, and it works on a row written before
      // `provider_customer_id` was ever filled — where the Paddle adapter has
      // to throw.
      const rows = fiveRows();
      rows[0].providerCustomerId = null;
      const { adapter, postCalls } = makeAdapter({ rows });
      await expect(adapter.createPortalLink(1, 'portal')).resolves.toEqual({
        url: 'https://portal.polar.test/cs_1',
      });
      expect(postCalls()[0].body).toEqual({ external_customer_id: 'u1' });
    });

    it('opens the Billing page, where the cards are, for update_payment_method', async () => {
      // The real shape: the overview, with the session token in the query.
      const portal =
        'https://sandbox.polar.sh/schedura/portal/overview?customer_session_token=polar_cst_x&email=a%40b.c';
      const { adapter } = makeAdapter({
        rows: fiveRows(),
        post: jest.fn((path: string) =>
          Promise.resolve(
            path === 'v1/customer-sessions/'
              ? { id: 'cs_1', customer_portal_url: portal }
              : {},
          ),
        ),
      });
      await expect(
        adapter.createPortalLink(1, 'update_payment_method'),
      ).resolves.toEqual({
        url: 'https://sandbox.polar.sh/schedura/portal/settings?customer_session_token=polar_cst_x&email=a%40b.c',
      });
      // The plain portal button still opens the overview.
      await expect(adapter.createPortalLink(1, 'portal')).resolves.toEqual({
        url: portal,
      });
    });

    it('mints a session per call, never caching one', async () => {
      // Polar's token expires after an hour and their guidance is to "generate
      // a fresh link at click time rather than storing it". A cached URL is a
      // dead link to a customer who opens billing the next day.
      const { adapter, postCalls } = makeAdapter({ rows: fiveRows() });
      await adapter.createPortalLink(1, 'portal');
      await adapter.createPortalLink(1, 'portal');
      expect(
        postCalls().filter((c) => c.path === 'v1/customer-sessions/'),
      ).toHaveLength(2);
    });

    it('accepts, and ignores, the workspace a caller names', async () => {
      // Polar's portal has no return-url notion; the argument exists for
      // Stripe's sake and must not break the shared interface here.
      const { adapter } = makeAdapter({ rows: fiveRows() });
      await expect(
        adapter.createPortalLink(1, 'portal', { workspaceId: 'ws-1' }),
      ).resolves.toEqual({ url: 'https://portal.polar.test/cs_1' });
    });

    it('answers 502 PORTAL_UNAVAILABLE when no portal url comes back', async () => {
      // A settings page needs to distinguish "the portal is down" from "you
      // have no subscription", and a thrown 500 with no code cannot be told
      // apart from a bug in our own route.
      const logged = muteLogger();
      const { adapter } = makeAdapter({
        rows: fiveRows(),
        // `url` present, `customer_portal_url` absent: exactly the shape a
        // reader of the wrong field would mistake for success.
        post: jest.fn().mockResolvedValue({
          id: 'cs_1',
          token: 'tok',
          url: 'https://wrong-field.polar.test/cs_1',
        }),
      });

      const err = (await adapter
        .createPortalLink(1, 'portal')
        .catch((e: unknown) => e)) as {
        getStatus(): number;
        getResponse(): unknown;
      };

      expect(err.getStatus()).toBe(502);
      expect(err.getResponse()).toMatchObject({
        statusCode: 502,
        code: 'PORTAL_UNAVAILABLE',
      });
      expect(logged).toHaveBeenCalled();
    });

    it('refuses when the account has no polar BASE_PLAN row', async () => {
      const { adapter, postCalls } = makeAdapter({ rows: [] });
      await expect(adapter.createPortalLink(1, 'portal')).rejects.toThrow(
        /no provider rows/,
      );
      expect(postCalls()).toEqual([]);
    });
  });

  describe('listInvoices', () => {
    const order = (
      id: string,
      createdAt: string,
      over: Partial<PolarOrder> = {},
    ): PolarOrder => ({
      id,
      status: 'paid',
      created_at: createdAt,
      currency: 'usd',
      total_amount: 1900,
      ...over,
    });

    /** Answers each `v1/orders/` read per subscription id in the query. */
    function ordersBySub(map: Record<string, PolarOrder[]>) {
      return jest.fn((path: string) => {
        const match = /subscription_id=([^&]+)/.exec(path);
        const key = match?.[1];
        if (key !== undefined) {
          return Promise.resolve({ items: map[key] ?? [] });
        }
        return Promise.resolve({ status: 'active' });
      });
    }

    it('reads orders per subscription and merges them NEWEST FIRST', async () => {
      // An account is several Polar subscriptions, so its invoices are several
      // lists. Merged and re-sorted because each list is only sorted within
      // itself — concatenating them would interleave months.
      const { adapter } = makeAdapter({
        rows: [baseOnly()[0], fiveRows()[1]],
        get: ordersBySub({
          sub_base: [
            order('a1', '2026-10-01T00:00:00Z'),
            order('a2', '2026-11-01T00:00:00Z'),
          ],
          sub_channel: [
            order('b1', '2026-10-15T00:00:00Z', { total_amount: 500 }),
          ],
        }),
      });

      const out = await adapter.listInvoices(1, 10);
      expect(out.map((i) => i.id)).toEqual(['a2', 'b1', 'a1']);
    });

    it('maps an order into our invoice vocabulary', async () => {
      const { adapter } = makeAdapter({
        rows: [fiveRows()[1]],
        get: ordersBySub({
          sub_channel: [
            order('b1', '2026-10-15T00:00:00Z', { total_amount: 500 }),
          ],
        }),
      });

      await expect(adapter.listInvoices(1, 10)).resolves.toEqual([
        {
          id: 'b1',
          date: '2026-10-15T00:00:00Z',
          description: 'Extra Channel',
          amountCents: 500,
          currency: 'USD',
          status: 'paid',
          downloadUrl: null,
        },
      ]);
    });

    it('reads total_amount, NOT subtotal_amount or net_amount', async () => {
      // Polar exposes seven amount fields. `total_amount` is after discounts
      // AND taxes: what the customer actually paid. `subtotal_amount` is before
      // discounts and `net_amount` before tax, so either would UNDER-report a
      // real charge on a billing page — the customer sees less than their card
      // statement.
      const { adapter } = makeAdapter({
        rows: baseOnly(),
        get: ordersBySub({
          sub_base: [
            {
              id: 'o1',
              status: 'paid',
              created_at: '2026-10-01T00:00:00Z',
              total_amount: 2900,
              // The decoys, set LOWER so reading either one fails loudly.
              subtotal_amount: 2500,
              net_amount: 2700,
            } as PolarOrder,
          ],
        }),
      });
      const out = await adapter.listInvoices(1, 10);
      expect(out[0].amountCents).toBe(2900);
    });

    it('reads zero rather than NaN when an order carries no total', async () => {
      const { adapter } = makeAdapter({
        rows: baseOnly(),
        get: ordersBySub({
          sub_base: [
            {
              id: 'o1',
              status: 'paid',
              created_at: '2026-10-01T00:00:00Z',
            } as PolarOrder,
          ],
        }),
      });
      const out = await adapter.listInvoices(1, 10);
      expect(out[0].amountCents).toBe(0);
      expect(out[0].currency).toBe('USD');
    });

    it('describes the base plan by NAME and an add-on by its own label', async () => {
      const { adapter } = makeAdapter({
        rows: [baseOnly()[0], fiveRows()[1]],
        get: ordersBySub({
          sub_base: [order('a1', '2026-11-01T00:00:00Z')],
          sub_channel: [order('b1', '2026-10-15T00:00:00Z')],
        }),
      });
      const out = await adapter.listInvoices(1, 10);
      expect(out.map((i) => i.description)).toEqual([
        'Pro plan',
        'Extra Channel',
      ]);
    });

    it('asks Polar for the limit, because its DEFAULT is only ten', async () => {
      // Omitting `limit` silently returns the first ten orders and looks
      // complete — a customer with a year of history would see two months.
      const { adapter, getPaths } = makeAdapter({
        rows: baseOnly(),
        get: ordersBySub({ sub_base: [] }),
      });
      await adapter.listInvoices(1, 25);
      expect(getPaths()[0]).toBe(
        'v1/orders/?subscription_id=sub_base&limit=25',
      );
    });

    it('clamps the limit to Polar’s maximum of 100', async () => {
      // Asking for more is a 422, which would read as "invoices are broken".
      const { adapter, getPaths } = makeAdapter({
        rows: baseOnly(),
        get: ordersBySub({ sub_base: [] }),
      });
      await adapter.listInvoices(1, 5000);
      expect(getPaths()[0]).toContain('limit=100');
    });

    it('asks for at least one, never limit=0', async () => {
      const { adapter, getPaths } = makeAdapter({
        rows: baseOnly(),
        get: ordersBySub({ sub_base: [] }),
      });
      await adapter.listInvoices(1, 0);
      expect(getPaths()[0]).toContain('limit=1');
    });

    it('returns only the newest `limit` of the MERGED list', async () => {
      // Each per-row list is already cut to `limit`, so the merge can hold more
      // than the caller asked for — the final slice is what makes the page size
      // honest.
      const { adapter } = makeAdapter({
        rows: [baseOnly()[0], fiveRows()[1]],
        get: ordersBySub({
          sub_base: [
            order('a1', '2026-10-01T00:00:00Z'),
            order('a2', '2026-11-01T00:00:00Z'),
          ],
          sub_channel: [order('b1', '2026-10-15T00:00:00Z')],
        }),
      });
      const out = await adapter.listInvoices(1, 2);
      expect(out.map((i) => i.id)).toEqual(['a2', 'b1']);
    });

    it('leaves downloadUrl NULL rather than fetching N PDFs', async () => {
      // Invoices are generate-then-fetch: `GET /v1/orders/{id}/invoice` 404s
      // until a `POST` to the same path has queued one, asynchronously (202).
      // A GET-first reader fails on most orders, so the portal owns the
      // download — and no invoice endpoint is called here at all.
      const { adapter, getPaths } = makeAdapter({
        rows: baseOnly(),
        get: ordersBySub({ sub_base: [order('a1', '2026-11-01T00:00:00Z')] }),
      });
      const out = await adapter.listInvoices(1, 10);
      expect(out[0].downloadUrl).toBeNull();
      expect(getPaths().some((p) => p.includes('/invoice'))).toBe(false);
    });

    it('skips rows belonging to another provider', async () => {
      // A Stripe subscription id in a `v1/orders/` query returns somebody
      // else's orders or nothing; either way it does not belong on this page.
      const rows: Row[] = [
        ...baseOnly(),
        {
          id: 9,
          itemType: 'EXTRA_CHANNEL',
          provider: 'stripe',
          providerSubscriptionId: 'sub_stripe_1',
          isDefault: false,
        },
      ];
      const { adapter, getPaths } = makeAdapter({
        rows,
        get: ordersBySub({ sub_base: [] }),
      });
      await adapter.listInvoices(1, 10);
      expect(getPaths()).toEqual([
        'v1/orders/?subscription_id=sub_base&limit=10',
      ]);
    });

    it('returns nothing, and calls nothing, when no polar row has an id', async () => {
      const rows = baseOnly();
      rows[0].providerSubscriptionId = null;
      const { adapter, getPaths } = makeAdapter({ rows });
      await expect(adapter.listInvoices(1, 10)).resolves.toEqual([]);
      expect(getPaths()).toEqual([]);
    });

    it('maps every Polar order status into our vocabulary', async () => {
      // `partially_refunded` -> `paid` is the one worth stating: it still took
      // money, and the settings screen shows the amount beside it. Calling it
      // `refunded` would read as "you got it all back".
      const { adapter } = makeAdapter({
        rows: baseOnly(),
        get: ordersBySub({
          sub_base: [
            order('o1', '2026-11-06T00:00:00Z', { status: 'paid' }),
            order('o2', '2026-11-05T00:00:00Z', { status: 'refunded' }),
            order('o3', '2026-11-04T00:00:00Z', {
              status: 'partially_refunded',
            }),
            order('o4', '2026-11-03T00:00:00Z', { status: 'void' }),
            order('o5', '2026-11-02T00:00:00Z', { status: 'pending' }),
            order('o6', '2026-11-01T00:00:00Z', { status: 'draft' }),
          ],
        }),
      });
      const out = await adapter.listInvoices(1, 10);
      expect(out.map((i) => i.status)).toEqual([
        'paid',
        'refunded',
        'paid',
        'void',
        'pending',
        'pending',
      ]);
    });
  });

  describe('getBillingProfile', () => {
    it('returns the contact and a NULL card', async () => {
      // Polar's subscription and customer objects do not carry the card brand
      // or last four. Null rather than a guess — a wrong last4 on a settings
      // page reads as the wrong card being charged.
      const { adapter, getPaths } = makeAdapter({
        rows: fiveRows(),
        get: jest.fn().mockResolvedValue({
          email: 'ada@x.test',
          name: 'Ada',
          billing_address: { country: 'GB' },
        }),
      });

      await expect(adapter.getBillingProfile(1)).resolves.toEqual({
        card: null,
        billingDetails: {
          name: 'Ada',
          email: 'ada@x.test',
          country: 'GB',
          address: {
            line1: null,
            line2: null,
            city: null,
            state: null,
            postalCode: null,
            country: 'GB',
          },
          taxId: null,
        },
      });
      expect(getPaths()).toEqual(['v1/customers/cus_1']);
    });

    it('prefers billing_name over the display name', async () => {
      // The name on the invoice is the one that has to match the card; a
      // display name of "ada" on a company's receipt is wrong.
      const { adapter } = makeAdapter({
        rows: fiveRows(),
        get: jest.fn().mockResolvedValue({
          email: 'ada@x.test',
          name: 'ada',
          billing_name: 'Ada Lovelace Ltd',
        }),
      });
      const out = await adapter.getBillingProfile(1);
      expect(out.billingDetails?.name).toBe('Ada Lovelace Ltd');
    });

    it('falls back to the EXTERNAL customer route when none is recorded', async () => {
      // Works even on a row written before `provider_customer_id` was filled,
      // which is why no mapping table is needed. The id is URL-encoded: a user
      // id is a UUID today, but encoding it is what keeps this route safe if
      // that ever stops being true.
      const rows = fiveRows();
      rows[0].providerCustomerId = null;
      const { adapter, getPaths } = makeAdapter({
        rows,
        account: { userId: 'u/1', planCode: 'PRO' },
        get: jest.fn().mockResolvedValue({ email: 'ada@x.test' }),
      });

      await adapter.getBillingProfile(1);
      expect(getPaths()).toEqual(['v1/customers/external/u%2F1']);
    });

    it('reports nulls rather than throwing when Polar sends an empty customer', async () => {
      // A settings page with blank contact fields is readable; a 500 on it is
      // not, and nothing here is load-bearing enough to fail the request.
      const { adapter } = makeAdapter({
        rows: fiveRows(),
        get: jest.fn().mockResolvedValue({}),
      });
      await expect(adapter.getBillingProfile(1)).resolves.toEqual({
        card: null,
        billingDetails: {
          name: null,
          email: null,
          country: null,
          address: null,
          taxId: null,
        },
      });
    });

    it('reads the full address and the tax ID value for the edit dialog', async () => {
      // Polar answers tax_id as [value, format]; the dialog shows the value a
      // person typed, never "eu_vat".
      const { adapter } = makeAdapter({
        rows: fiveRows(),
        get: jest.fn().mockResolvedValue({
          email: 'ada@x.test',
          billing_name: 'Ada Ltd',
          billing_address: {
            line1: '1 Rue X',
            line2: 'Floor 2',
            postal_code: '75001',
            city: 'Paris',
            state: null,
            country: 'FR',
          },
          tax_id: ['FR61954506077', 'eu_vat'],
        }),
      });

      const out = await adapter.getBillingProfile(1);
      expect(out.billingDetails?.address).toEqual({
        line1: '1 Rue X',
        line2: 'Floor 2',
        city: 'Paris',
        state: null,
        postalCode: '75001',
        country: 'FR',
      });
      expect(out.billingDetails?.taxId).toBe('FR61954506077');
    });

    it('refuses when the account has no polar BASE_PLAN row', async () => {
      const { adapter, getPaths } = makeAdapter({
        rows: [
          {
            id: 2,
            itemType: 'EXTRA_CHANNEL',
            provider: 'polar',
            providerSubscriptionId: 'sub_channel',
            isDefault: false,
          },
        ],
      });
      await expect(adapter.getBillingProfile(1)).rejects.toThrow(
        /no polar BASE_PLAN/i,
      );
      expect(getPaths()).toEqual([]);
    });
  });

  describe('updateBillingDetails', () => {
    const DETAILS = {
      name: 'Ada Lovelace Ltd',
      address: {
        line1: '1 Analytical St',
        line2: null,
        city: 'London',
        state: null,
        postalCode: 'N1 9GU',
        country: 'GB',
      },
      taxId: 'GB123456789',
    };

    it('writes AS THE CUSTOMER, with billing_name, through a fresh session', async () => {
      // The org route (`PATCH /v1/customers/{id}`) has no billing_name, and
      // Polar prints billing_name on invoices whenever it is set — so an edit
      // there would "save" and change nothing a customer sees.
      const { adapter, polar, postCalls } = makeAdapter({ rows: fiveRows() });

      await adapter.updateBillingDetails(1, DETAILS);

      expect(postCalls()).toEqual([
        { path: 'v1/customer-sessions/', body: { customer_id: 'cus_1' } },
      ]);
      expect(polar.patchAsCustomer).toHaveBeenCalledWith(
        'v1/customer-portal/customers/me',
        {
          billing_name: 'Ada Lovelace Ltd',
          billing_address: {
            line1: '1 Analytical St',
            line2: null,
            city: 'London',
            state: null,
            postal_code: 'N1 9GU',
            country: 'GB',
          },
          tax_id: 'GB123456789',
        },
        'tok',
      );
      expect(polar.patch).not.toHaveBeenCalled();
    });

    it('sends a null tax ID to clear it', async () => {
      const { adapter, polar } = makeAdapter({ rows: fiveRows() });
      await adapter.updateBillingDetails(1, { ...DETAILS, taxId: null });
      const body = (polar.patchAsCustomer.mock.calls[0] as unknown[])[1];
      expect(body).toMatchObject({ tax_id: null });
    });

    it.each([
      [['body', 'tax_id'], 'taxId'],
      [['body', 'billing_address', 'postal_code'], 'address'],
      [['body', 'billing_name'], 'name'],
      [['body'], null],
    ])('turns a Polar 422 at %j into a rejection of %s', async (loc, field) => {
      const { adapter } = makeAdapter({
        rows: fiveRows(),
        patchAsCustomer: jest
          .fn()
          .mockRejectedValue(
            new PolarValidationError('422', [{ loc, msg: 'Invalid value' }]),
          ),
      });

      const err = (await adapter
        .updateBillingDetails(1, DETAILS)
        .catch((e: unknown) => e)) as BillingDetailsRejectedError;

      expect(err).toBeInstanceOf(BillingDetailsRejectedError);
      expect(err.field).toBe(field);
      expect(err.detail).toBe('Invalid value');
    });

    it('lets any other Polar failure through unchanged', async () => {
      const boom = new Error('Polar 500');
      const { adapter } = makeAdapter({
        rows: fiveRows(),
        patchAsCustomer: jest.fn().mockRejectedValue(boom),
      });
      await expect(adapter.updateBillingDetails(1, DETAILS)).rejects.toBe(boom);
    });

    it('answers 502 without writing when Polar returns no session token', async () => {
      const { adapter, polar } = makeAdapter({
        rows: fiveRows(),
        post: jest.fn().mockResolvedValue({ id: 'cs_1' }),
      });
      await expect(adapter.updateBillingDetails(1, DETAILS)).rejects.toThrow(
        /cannot be saved right now/,
      );
      expect(polar.patchAsCustomer).not.toHaveBeenCalled();
    });
  });
});
