/**
 * An add-on DECREASE, where the provider defers the billing change.
 *
 * THE BUG THIS PINS, and it is a money bug in the customer's favour's
 * opposite direction — they pay for capacity they no longer have.
 *
 * `removeAddon` used to drop `subscription_items.quantity` and
 * `extra*Purchased` the moment the customer asked. That is correct on Paddle
 * and Stripe, whose "take less" mode (`do_not_bill`) applies the smaller
 * quantity NOW and simply does not refund the month. It is wrong on Polar:
 * `PRORATION_DOWN` there is `next_period`, which keeps billing the OLD
 * quantity until the period ends and parks the new one in
 * `pending_update.units`. So the customer lost seats immediately while still
 * being charged for them.
 *
 * The fix is the shape `plan-change.service.ts` already uses for a plan
 * downgrade: record the intent at the provider, keep the entitlement, and let
 * the renewal webhook apply the cut. `defersAddonDecrease` on the adapter is
 * what tells the service which kind of provider it is talking to — a
 * capability flag rather than a provider-name check, so the service keeps
 * deciding WHAT was asked for and each adapter owns what its provider does.
 *
 * ASSERTED ON THE WRITES, not on the adapter mock: the question is whether
 * our own tables changed, and a mocked writer asserted only to have been
 * called proves nothing about that.
 */

const mockDb = {
  select: jest.fn(),
  update: jest.fn(),
  insert: jest.fn(),
  delete: jest.fn(),
};

jest.mock('../../drizzle/db', () => ({ db: mockDb }));

import { AddonService } from './addon.service';

/* The fakes below stand in for drizzle's fluent builders, whose chain types
   are not expressible here — `any` is deliberate and confined to the fakes. */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */

let selectResults: unknown[][];

/** Tables an UPDATE was issued against, and what it set. */
let updates: { set: any }[];
/** How many DELETEs were issued. */
let deletes: number;

function makeSelectChain(): any {
  const rows = selectResults.shift() ?? [];
  const chain: any = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    then: (resolve: (v: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve),
  };
  return chain;
}

function makeUpdateChain(): any {
  const chain: any = {
    set: (v: unknown) => {
      updates.push({ set: v });
      return chain;
    },
    where: () => chain,
    then: (resolve: (v: unknown) => unknown) =>
      Promise.resolve([]).then(resolve),
  };
  return chain;
}

function makeDeleteChain(): any {
  const chain: any = {
    where: () => {
      deletes += 1;
      return chain;
    },
    then: (resolve: (v: unknown) => unknown) =>
      Promise.resolve([]).then(resolve),
  };
  return chain;
}

function makeInsertChain(): any {
  const chain: any = {
    values: () => chain,
    returning: () => Promise.resolve([{ id: 99 }]),
    then: (resolve: (v: unknown) => unknown) =>
      Promise.resolve([{ id: 99 }]).then(resolve),
  };
  return chain;
}

const WORKSPACE_ROW = { id: 'ws-1', ownerId: 'user-1' };

const SUBSCRIPTION = {
  id: 42,
  userId: 'user-1',
  planCode: 'PRO',
  status: 'active',
};

/** Three seats bought; the customer is dropping to one. */
const ITEM = {
  id: 7,
  subscriptionId: 42,
  itemType: 'EXTRA_MEMBER',
  quantity: 3,
  unitPriceCents: 300,
};

/** Room to shrink: the usage check must not be what blocks the removal. */
const USAGE = {
  workspaceId: 'ws-1',
  channelsLimit: 8,
  membersLimit: 6,
  channelsCount: 1,
  membersCount: 1,
  extraChannelsPurchased: 0,
  extraMembersPurchased: 3,
  extraAiTokensPurchased: 0,
};

const PRICING = { unitsPerQuantity: 1 };

function makeService(defersAddonDecrease: boolean) {
  const adapter = {
    name: defersAddonDecrease ? 'polar' : 'paddle',
    defersAddonDecrease,
    changeAddonQuantity: jest.fn().mockResolvedValue(undefined),
    removeAddon: jest.fn().mockResolvedValue(undefined),
  };

  const providers = {
    adapterForSubscription: jest.fn().mockResolvedValue(adapter),
  };

  const usageService = {
    getWorkspaceUsage: jest.fn().mockResolvedValue({
      channelsLimit: 8,
      membersLimit: 6,
      aiTokensLimit: 1000,
    }),
    updateWorkspaceLimits: jest.fn().mockResolvedValue(undefined),
  };

  const lookup = {
    getPrimaryWorkspaceId: jest.fn().mockResolvedValue('ws-1'),
    applyLimitsToAllWorkspaces: jest.fn().mockResolvedValue(undefined),
    getAddonQuantities: jest.fn().mockResolvedValue({}),
    findByUserId: jest.fn().mockResolvedValue(SUBSCRIPTION),
  };

  const service = new AddonService(
    { getSubscription: jest.fn() } as never,
    usageService as never,
    lookup as never,
    providers as never,
  );

  return { service, adapter, usageService };
}

/**
 * The selects `removeAddon` issues, in order: workspace, subscription, item,
 * usage, then the add-on pricing row.
 */
function seedSelects(): void {
  selectResults = [[WORKSPACE_ROW], [SUBSCRIPTION], [ITEM], [USAGE], [PRICING]];
}

beforeEach(() => {
  jest.clearAllMocks();
  updates = [];
  deletes = 0;
  seedSelects();
  mockDb.select.mockImplementation(() => makeSelectChain());
  mockDb.update.mockImplementation(() => makeUpdateChain());
  mockDb.delete.mockImplementation(() => makeDeleteChain());
  mockDb.insert.mockImplementation(() => makeInsertChain());
});

describe('removeAddon on a provider that DEFERS the decrease', () => {
  it('leaves the item quantity and the purchased capacity ALONE', async () => {
    const { service, adapter, usageService } = makeService(true);

    const res = await service.removeAddon('ws-1', 'user-1', 'EXTRA_MEMBER', 2);

    // The intent still reaches the provider: Polar records the cut and
    // applies it at the period end.
    expect(adapter.changeAddonQuantity).toHaveBeenCalledWith(
      42,
      'EXTRA_MEMBER',
      1,
    );

    // But NOTHING of ours shrinks yet. The customer is still being billed for
    // three seats, so they still have three.
    //
    // Asserted as "no quantity was written" rather than "the row still says
    // 3": the fake has no table state, and the invariant under test is that
    // this path issues no such write.
    const quantityWrites = updates.filter(
      (u) => u.set && typeof u.set.quantity === 'number',
    );
    expect(quantityWrites).toHaveLength(0);

    // And the purchased column, which is what every reader adds to the plan's
    // base allowance, is untouched.
    expect(usageService.updateWorkspaceLimits).not.toHaveBeenCalled();

    // The customer is still told what will happen.
    expect(res.remainingQuantity).toBe(1);
  });

  it('does not DELETE the item row when the last unit is removed', async () => {
    // Removing the last one cancels the Polar subscription at period end. The
    // item row is what the rest of the app reads for quantities, so deleting
    // it now would strip the capacity the customer is still paying for. The
    // terminal webhook (`revokeAddon`) deletes it when Polar actually ends it.
    const { service, adapter } = makeService(true);

    await service.removeAddon('ws-1', 'user-1', 'EXTRA_MEMBER', 3);

    expect(adapter.removeAddon).toHaveBeenCalledWith(42, 'EXTRA_MEMBER');
    expect(deletes).toBe(0);
  });
});

describe('removeAddon on a provider that applies it IMMEDIATELY', () => {
  it('still writes the lower quantity and the lower capacity', async () => {
    // The regression guard for the other half. Paddle's `do_not_bill` and
    // Stripe's default apply the smaller quantity now and simply do not
    // refund the month, which is the industry default — so the behaviour
    // there must not change.
    const { service, usageService } = makeService(false);

    await service.removeAddon('ws-1', 'user-1', 'EXTRA_MEMBER', 2);

    const quantityWrites = updates.filter((u) => u.set && u.set.quantity === 1);
    expect(quantityWrites).toHaveLength(1);

    expect(usageService.updateWorkspaceLimits).toHaveBeenCalledWith('ws-1', {
      extraMembersPurchased: 1,
    });
  });

  it('DELETES the item row when the last unit is removed', async () => {
    const { service } = makeService(false);

    await service.removeAddon('ws-1', 'user-1', 'EXTRA_MEMBER', 3);

    expect(deletes).toBe(1);
  });
});
