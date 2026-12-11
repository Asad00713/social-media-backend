/**
 * What an upgrade charges TODAY, as the owner sees it before confirming.
 *
 * The figure comes from Stripe's own preview of the prorations, so it is the
 * number the upgrade then collects, not an estimate from the plan prices. One
 * case can need our help: a paid downgrade already moved the Stripe item to
 * the lower price, and `changePlan` puts the paid price back first, so the
 * real credit is at the paid price. A `flexible` subscription (all of ours)
 * already credits the last BILLED amount, the paid price, so its preview is
 * right as it stands; only a `classic` one credits the lower price and needs
 * scaling. The quote must match what `changePlan` charges.
 *
 * ts-jest runs transpile-only here (`isolatedModules`); every assertion below
 * is on a runtime value.
 */

const mockDb = {
  select: jest.fn(),
  update: jest.fn(),
  insert: jest.fn(),
  delete: jest.fn(),
};

jest.mock('../../drizzle/db', () => ({ db: mockDb }));

import { PlanChangeService } from './plan-change.service';

/* The fakes below stand in for drizzle's fluent builders, whose chain types are
   not expressible here — `any` is deliberate and confined to the fakes. */
/* eslint-disable @typescript-eslint/no-unsafe-return */

let selectResults: unknown[][];

function makeSelectChain(): any {
  const rows = selectResults.shift() ?? [];
  const chain: any = {
    from: () => chain,
    where: () => chain,
    limit: () => chain,
    then: (resolve: (v: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve),
  };
  return chain;
}

const WORKSPACE = { id: 'ws-1', ownerId: 'user-1' };

const SUB = {
  id: 42,
  userId: 'user-1',
  planCode: 'PRO',
  status: 'active',
  scheduledPlanCode: null as string | null,
  cancelAtPeriodEnd: false,
  currentPeriodEnd: new Date('2027-01-10'),
};

const plan = (code: string, name: string, basePriceCents: number) => ({
  code,
  name,
  basePriceCents,
  isActive: true,
  channelsPerWorkspace: 8,
  membersPerWorkspace: 5,
  maxWorkspaces: 3,
});

const BASIC = plan('BASIC', 'Basic', 1200);
const PRO = plan('PRO', 'Pro', 2900);
const MAX = plan('MAX', 'Max', 7900);

function build(opts: {
  sub?: Partial<typeof SUB>;
  current?: ReturnType<typeof plan>;
  target?: ReturnType<typeof plan>;
  quote?: jest.Mock;
  adapterName?: string;
  /** The provider has no quotePlanChange at all (every adapter but Stripe). */
  cannotQuote?: boolean;
  /** Selects after the four every preview makes (workspace, sub, 2 plans). */
  extraSelects?: unknown[][];
}) {
  selectResults = [
    [WORKSPACE],
    [{ ...SUB, ...opts.sub }],
    [opts.current ?? PRO],
    [opts.target ?? MAX],
    ...(opts.extraSelects ?? []),
  ];
  mockDb.select.mockImplementation(() => makeSelectChain());

  const quotePlanChange =
    opts.quote ??
    jest.fn().mockResolvedValue({
      currency: 'usd',
      creditBasis: 'last_billed',
      prorationDate: 1_800_000_000,
      lines: [
        { itemType: 'BASE_PLAN', amountCents: -1450 },
        { itemType: 'BASE_PLAN', amountCents: 3950 },
      ],
    });
  const adapter = {
    name: opts.adapterName ?? 'stripe',
    quotePlanChange: opts.cannotQuote ? undefined : quotePlanChange,
  };
  const providers = {
    adapterForSubscription: jest.fn().mockResolvedValue(adapter),
  };
  const usageService = {
    canDowngrade: jest
      .fn()
      .mockResolvedValue({ canDowngrade: true, issues: [] }),
  };
  const service = new PlanChangeService(
    {} as never,
    usageService as never,
    {} as never,
    {} as never,
    providers as never,
  );
  return { service, quotePlanChange };
}

beforeEach(() => jest.clearAllMocks());

describe('previewPlanChange: what an upgrade charges today', () => {
  it('quotes the sum of the proration lines Stripe previews', async () => {
    const { service, quotePlanChange } = build({});

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX', {
      quote: true,
    });

    expect(quotePlanChange).toHaveBeenCalledWith(42, 'MAX');
    expect(preview.amountDueNowCents).toBe(2500);
    // The old field carries the same number, so nothing reads two answers.
    expect(preview.proratedAmountCents).toBe(2500);
  });

  // The confirm sends this back, so the upgrade is prorated at the very
  // second the figure was priced at and charges exactly that figure.
  it('returns the moment the quote was priced at', async () => {
    const { service } = build({});

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX', {
      quote: true,
    });

    expect(preview.prorationDate).toBe(1_800_000_000);
  });

  it('returns no moment when there is no figure', async () => {
    const unquoted = await build({}).service.previewPlanChange(
      'ws-1',
      'user-1',
      'MAX',
    );
    const failed = await build({
      quote: jest.fn().mockRejectedValue(new Error('Stripe timed out')),
    }).service.previewPlanChange('ws-1', 'user-1', 'MAX', { quote: true });
    const downgrade = await build({ target: BASIC }).service.previewPlanChange(
      'ws-1',
      'user-1',
      'BASIC',
      { quote: true },
    );

    expect(unquoted.prorationDate).toBeNull();
    expect(failed.prorationDate).toBeNull();
    expect(downgrade.prorationDate).toBeNull();
  });

  it('includes the add-on lines, which change price with the plan', async () => {
    const { service } = build({
      quote: jest.fn().mockResolvedValue({
        currency: 'usd',
        lines: [
          { itemType: 'BASE_PLAN', amountCents: -1450 },
          { itemType: 'BASE_PLAN', amountCents: 3950 },
          { itemType: 'EXTRA_CHANNEL', amountCents: -250 },
          { itemType: 'EXTRA_CHANNEL', amountCents: 150 },
        ],
      }),
    });

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX', {
      quote: true,
    });

    expect(preview.amountDueNowCents).toBe(2400);
  });

  it('does not call Stripe when no quote is asked for (changePlan validates through here)', async () => {
    const { service, quotePlanChange } = build({});

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX');

    expect(quotePlanChange).not.toHaveBeenCalled();
    expect(preview.amountDueNowCents).toBeNull();
  });

  it('says nothing is charged today for a downgrade, without asking Stripe', async () => {
    const { service, quotePlanChange } = build({ target: BASIC });

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'BASIC', {
      quote: true,
    });

    expect(quotePlanChange).not.toHaveBeenCalled();
    expect(preview.amountDueNowCents).toBe(0);
  });

  it('returns no figure, rather than failing the preview, when Stripe cannot quote', async () => {
    const { service } = build({
      quote: jest.fn().mockRejectedValue(new Error('Stripe timed out')),
    });

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX', {
      quote: true,
    });

    expect(preview.amountDueNowCents).toBeNull();
    expect(preview.canChange).toBe(true);
  });

  it('returns no figure for a provider that cannot quote', async () => {
    const { service } = build({ adapterName: 'polar', cannotQuote: true });

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX', {
      quote: true,
    });

    expect(preview.amountDueNowCents).toBeNull();
  });

  it('never quotes a negative amount to pay', async () => {
    const { service } = build({
      quote: jest.fn().mockResolvedValue({
        currency: 'usd',
        lines: [
          { itemType: 'BASE_PLAN', amountCents: -5000 },
          { itemType: 'BASE_PLAN', amountCents: 3950 },
        ],
      }),
    });

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX', {
      quote: true,
    });

    expect(preview.amountDueNowCents).toBe(0);
  });
});

describe('previewPlanChange: upgrading while a paid downgrade is scheduled', () => {
  // Pro, with Basic scheduled: Stripe already holds the Basic prices, so its
  // preview credits the unused time at Basic's $12. changePlan puts Pro's $29
  // back first, so the real credit is $29's share of the same unused time.
  const SCHEDULED = { scheduledPlanCode: 'BASIC' };
  const PLANS = [
    { code: 'PRO', basePriceCents: 2900 },
    { code: 'BASIC', basePriceCents: 1200 },
  ];
  const ADDON_PRICES = [
    { planCode: 'PRO', addonType: 'EXTRA_CHANNEL', pricePerUnitCents: 500 },
    { planCode: 'BASIC', addonType: 'EXTRA_CHANNEL', pricePerUnitCents: 400 },
  ];

  // Flexible billing mode (the default for every subscription created on API
  // 2025-09-30.clover or later, which is all of ours) credits the unused time
  // at the amount the item was last BILLED, not at the price it holds now. The
  // Basic swap billed nothing, so Stripe already credits Pro's $29: scaling it
  // again would quote $4.46 for an upgrade that charges $25.00.
  it('leaves the credit alone when Stripe already credits the last billed amount (flexible)', async () => {
    const { service } = build({
      sub: SCHEDULED,
      quote: jest.fn().mockResolvedValue({
        currency: 'usd',
        creditBasis: 'last_billed',
        lines: [
          // Half the period left: half of Pro's billed $29 credited, half of Max charged.
          { itemType: 'BASE_PLAN', amountCents: -1450 },
          { itemType: 'BASE_PLAN', amountCents: 3950 },
          { itemType: 'EXTRA_CHANNEL', amountCents: -250 },
          { itemType: 'EXTRA_CHANNEL', amountCents: 150 },
        ],
      }),
      extraSelects: [PLANS, ADDON_PRICES],
    });

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX', {
      quote: true,
    });

    expect(preview.amountDueNowCents).toBe(2400);
  });

  it('returns no figure when it cannot tell which price Stripe credited at', async () => {
    const { service } = build({
      sub: SCHEDULED,
      quote: jest.fn().mockResolvedValue({
        currency: 'usd',
        creditBasis: null,
        lines: [
          { itemType: 'BASE_PLAN', amountCents: -600 },
          { itemType: 'BASE_PLAN', amountCents: 3950 },
        ],
      }),
      extraSelects: [PLANS, ADDON_PRICES],
    });

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX', {
      quote: true,
    });

    expect(preview.amountDueNowCents).toBeNull();
  });

  it('credits the unused time at the paid price, as changePlan will (classic)', async () => {
    const { service } = build({
      sub: SCHEDULED,
      quote: jest.fn().mockResolvedValue({
        currency: 'usd',
        creditBasis: 'current_price',
        lines: [
          // Half the period left: half of Basic's $12 credited, half of Max charged.
          { itemType: 'BASE_PLAN', amountCents: -600 },
          { itemType: 'BASE_PLAN', amountCents: 3950 },
        ],
      }),
      extraSelects: [PLANS, ADDON_PRICES],
    });

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX', {
      quote: true,
    });

    // -600 × 2900/1200 = -1450; 3950 - 1450 = 2500, the same as with no schedule.
    expect(preview.amountDueNowCents).toBe(2500);
  });

  it('scales an add-on credit by its own two prices (classic)', async () => {
    const { service } = build({
      sub: SCHEDULED,
      quote: jest.fn().mockResolvedValue({
        currency: 'usd',
        creditBasis: 'current_price',
        lines: [
          { itemType: 'BASE_PLAN', amountCents: -600 },
          { itemType: 'BASE_PLAN', amountCents: 3950 },
          { itemType: 'EXTRA_CHANNEL', amountCents: -200 },
          { itemType: 'EXTRA_CHANNEL', amountCents: 150 },
        ],
      }),
      extraSelects: [PLANS, ADDON_PRICES],
    });

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX', {
      quote: true,
    });

    // Base 2500, channel -200 × 500/400 = -250 + 150 = -100.
    expect(preview.amountDueNowCents).toBe(2400);
  });

  it('returns no figure when a credited line has no price to scale by', async () => {
    const { service } = build({
      sub: SCHEDULED,
      quote: jest.fn().mockResolvedValue({
        currency: 'usd',
        creditBasis: 'current_price',
        lines: [
          { itemType: 'BASE_PLAN', amountCents: -600 },
          { itemType: 'BASE_PLAN', amountCents: 3950 },
          { itemType: 'EXTRA_WORKSPACE', amountCents: -300 },
        ],
      }),
      extraSelects: [PLANS, ADDON_PRICES],
    });

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX', {
      quote: true,
    });

    expect(preview.amountDueNowCents).toBeNull();
  });

  it('leaves the credit alone when FREE is scheduled (a cancel, not a price swap)', async () => {
    const { service } = build({ sub: { scheduledPlanCode: 'FREE' } });

    const preview = await service.previewPlanChange('ws-1', 'user-1', 'MAX', {
      quote: true,
    });

    expect(preview.amountDueNowCents).toBe(2500);
  });
});
