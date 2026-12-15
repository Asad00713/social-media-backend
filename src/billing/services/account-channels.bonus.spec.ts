/**
 * Bonus channels: an operator grants a FREE account extra channel slots
 * (`users.bonus_channels`) without moving it to a paid plan.
 *
 * The rules these tests pin:
 *   - the ceiling is plan + add-ons + bonus, ONLY while the entitled plan is
 *     FREE; on any paid plan the bonus is ignored (the column is kept, just
 *     not counted), and it counts again once the account falls back to FREE;
 *   - UNLIMITED stays UNLIMITED; a bonus of 0 changes nothing;
 *   - the bonus never unlocks a paid-only platform (X);
 *   - every reader of the account's channel ceiling reports the same number.
 */

const mockDb = {
  select: jest.fn(),
  update: jest.fn(),
};

jest.mock('../../drizzle/db', () => ({ db: mockDb }));

import { ForbiddenException } from '@nestjs/common';
import { AccountChannelsService } from './account-channels.service';
import {
  UNLIMITED,
  accountChannelCeiling,
  countsBonusChannels,
} from './limit-resolver.util';
import { UsageService } from './usage.service';
import { DashboardService } from './dashboard.service';
import { ChannelSummaryService } from '../../channels/services/channel-summary.service';

/* The fakes below stand in for drizzle's fluent builders, whose chain types are
   not expressible here — `any` is deliberate and confined to the fakes. */
/* eslint-disable @typescript-eslint/no-unsafe-return */

let selectResults: unknown[][];

function makeSelectChain(): any {
  const rows = selectResults.shift() ?? [];
  const chain: any = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    then: (resolve: (v: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve),
  };
  return chain;
}

const FREE_LIMITS = {
  channelsPerWorkspace: 3,
  membersPerWorkspace: 1,
  maxWorkspaces: 1,
  aiTokensPerMonth: 0,
  queuedPostsPerChannel: 10,
  storageBytesPerWorkspace: 524288000,
};

const BASIC_LIMITS = { ...FREE_LIMITS, channelsPerWorkspace: 5 };

const NO_ADDONS = {
  extraChannels: 0,
  extraMembers: 0,
  extraWorkspaces: 0,
  extraAiTokens: 0,
};

const LIMITS_BY_CODE: Record<string, typeof FREE_LIMITS> = {
  FREE: FREE_LIMITS,
  BASIC: BASIC_LIMITS,
};

interface AccountSetup {
  subscription?: { id: number; planCode: string; status: string } | null;
  bonus?: number;
  extraChannels?: number;
  planLimits?: Record<string, typeof FREE_LIMITS>;
}

function makeLookup(setup: AccountSetup = {}) {
  const limits = setup.planLimits ?? LIMITS_BY_CODE;
  return {
    findByUserId: jest.fn().mockResolvedValue(setup.subscription ?? null),
    getPlanLimits: jest.fn((code: string) =>
      Promise.resolve(limits[code] ?? FREE_LIMITS),
    ),
    getAddonQuantities: jest.fn().mockResolvedValue({
      ...NO_ADDONS,
      extraChannels: setup.extraChannels ?? 0,
    }),
    getBonusChannels: jest.fn().mockResolvedValue(setup.bonus ?? 0),
    getOwnerId: jest.fn().mockResolvedValue('user-1'),
  };
}

function makeService(setup: AccountSetup = {}) {
  const lookup = makeLookup(setup);
  const service = new AccountChannelsService(lookup as never);
  return { service, lookup };
}

function makeTx() {
  return { execute: jest.fn().mockResolvedValue(undefined) };
}

beforeEach(() => {
  selectResults = [];
  mockDb.select.mockReset();
  mockDb.select.mockImplementation(() => makeSelectChain());
});

describe('accountChannelCeiling (pure)', () => {
  it('is plan + add-ons + bonus on FREE', () => {
    expect(accountChannelCeiling('FREE', 3, 1, 2)).toBe(6);
  });

  it('ignores the bonus on a paid plan', () => {
    expect(accountChannelCeiling('BASIC', 5, 1, 2)).toBe(6);
    expect(accountChannelCeiling('PRO', 8, 0, 4)).toBe(8);
  });

  it('keeps UNLIMITED unlimited, bonus or not', () => {
    expect(accountChannelCeiling('FREE', UNLIMITED, 0, 2)).toBe(UNLIMITED);
    expect(accountChannelCeiling('MAX', UNLIMITED, 3, 2)).toBe(UNLIMITED);
  });

  it('never lets a negative bonus shrink the plan', () => {
    expect(accountChannelCeiling('FREE', 3, 0, -5)).toBe(3);
  });

  it('counts the bonus on FREE only', () => {
    expect(countsBonusChannels('FREE')).toBe(true);
    for (const code of ['BASIC', 'PRO', 'MAX', 'ENTERPRISE']) {
      expect(countsBonusChannels(code)).toBe(false);
    }
  });
});

describe('AccountChannelsService.limitForUser with a bonus', () => {
  it('FREE (no subscription) + bonus 2 = 5', async () => {
    const { service } = makeService({ bonus: 2 });
    await expect(service.limitForUser('user-1')).resolves.toBe(5);
  });

  it('bonus 0 changes nothing: FREE stays at 3', async () => {
    const { service } = makeService({ bonus: 0 });
    await expect(service.limitForUser('user-1')).resolves.toBe(3);
  });

  it('adds add-ons and the bonus together on FREE (lapsed subscription keeps its add-ons)', async () => {
    const { service } = makeService({
      subscription: { id: 7, planCode: 'BASIC', status: 'canceled' },
      extraChannels: 1,
      bonus: 2,
    });
    // FREE 3 + 1 add-on + 2 bonus.
    await expect(service.limitForUser('user-1')).resolves.toBe(6);
  });

  it('UNLIMITED stays unlimited with a bonus', async () => {
    const { service } = makeService({
      bonus: 2,
      planLimits: {
        FREE: { ...FREE_LIMITS, channelsPerWorkspace: UNLIMITED },
      },
    });
    await expect(service.limitForUser('user-1')).resolves.toBe(UNLIMITED);
  });

  it('an active BASIC account with bonus 2 gets exactly BASIC + add-ons, not +2', async () => {
    const { service } = makeService({
      subscription: { id: 7, planCode: 'BASIC', status: 'active' },
      extraChannels: 1,
      bonus: 2,
    });
    // BASIC 5 + 1 add-on. The bonus is ignored on a paid plan.
    await expect(service.limitForUser('user-1')).resolves.toBe(6);
  });

  it.each(['canceled', 'past_due'])(
    'the same BASIC account, %s (entitled plan back to FREE), gets FREE + bonus again',
    async (status) => {
      const { service, lookup } = makeService({
        subscription: { id: 7, planCode: 'BASIC', status },
        bonus: 2,
      });
      await expect(service.limitForUser('user-1')).resolves.toBe(5);
      expect(lookup.getPlanLimits).toHaveBeenCalledWith('FREE');
    },
  );
});

describe('Connecting channels on FREE with bonus 2', () => {
  it('allows the 5th channel (4 held)', async () => {
    const { service } = makeService({ bonus: 2 });
    jest.spyOn(service, 'countForUser').mockResolvedValue(4);
    await expect(
      service.enforceWithinTransaction(makeTx(), 'user-1'),
    ).resolves.toBeUndefined();
  });

  it('refuses the 6th channel (5 held) with limit 5 in the body', async () => {
    const { service } = makeService({ bonus: 2 });
    jest.spyOn(service, 'countForUser').mockResolvedValue(5);
    const err: unknown = await service
      .enforceWithinTransaction(makeTx(), 'user-1')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: 'CHANNEL_LIMIT_REACHED',
      used: 5,
      limit: 5,
    });
  });

  it('bonus 0: the 4th channel is refused as before', async () => {
    const { service } = makeService({ bonus: 0 });
    jest.spyOn(service, 'countForUser').mockResolvedValue(3);
    await expect(
      service.enforceWithinTransaction(makeTx(), 'user-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a freed slot is released up to the bonus ceiling, not the plan one', async () => {
    const lookup = {
      ...makeLookup({ bonus: 2 }),
      releaseAccountChannelLocks: jest.fn().mockResolvedValue([]),
    };
    const service = new AccountChannelsService(lookup as never);
    await service.releaseFreedSlots('user-1');
    expect(lookup.releaseAccountChannelLocks).toHaveBeenCalledWith('user-1', 5);
  });
});

describe('The bonus never unlocks X', () => {
  async function codeOf(p: Promise<unknown>): Promise<unknown> {
    try {
      await p;
    } catch (e) {
      expect(e).toBeInstanceOf(ForbiddenException);
      return ((e as ForbiddenException).getResponse() as { code?: string })
        .code;
    }
    return 'ALLOWED';
  }

  it('refuses a new X channel on FREE with bonus 2 (the final write)', async () => {
    const { service } = makeService({ bonus: 2 });
    await expect(
      codeOf(service.assertPlatformAllowed('user-1', 'twitter')),
    ).resolves.toBe('PLAN_UPGRADE_REQUIRED');
  });

  it('refuses to start an X connect on FREE with bonus 2 (the OAuth start)', async () => {
    const { service } = makeService({ bonus: 2 });
    jest.spyOn(service, 'hasChannelOn').mockResolvedValue(false);
    await expect(
      codeOf(service.assertCanStartConnect('ws-1', 'twitter')),
    ).resolves.toBe('PLAN_UPGRADE_REQUIRED');
  });

  it('refuses a connect link offering X on FREE with bonus 2', async () => {
    const { service } = makeService({ bonus: 2 });
    await expect(
      codeOf(service.assertCanOfferNetworks('ws-1', ['linkedin', 'twitter'])),
    ).resolves.toBe('PLAN_UPGRADE_REQUIRED');
  });

  it('still tells the frontend the plan is not paid', async () => {
    const { service } = makeService({ bonus: 2 });
    await expect(service.platformAccessForUser('user-1')).resolves.toEqual({
      isPaidPlan: false,
      paidOnlyPlatforms: ['twitter'],
    });
  });

  it('allows other platforms on FREE with bonus 2', async () => {
    const { service } = makeService({ bonus: 2 });
    await expect(
      codeOf(service.assertPlatformAllowed('user-1', 'linkedin')),
    ).resolves.toBe('ALLOWED');
  });
});

describe('Every reader reports the same ceiling (FREE, bonus 2, 4 held)', () => {
  /**
   * The workspace's cached `workspace_usage` row still says 3: it holds the
   * plan's BASE allowance and is not where the channel ceiling is read from.
   * Every reader below must show the live account ceiling (5), not it.
   */
  const STALE_USAGE_ROW = {
    id: 1,
    workspaceId: 'ws-1',
    channelsCount: 4,
    channelsLimit: 3,
    extraChannelsPurchased: 0,
    membersCount: 1,
    membersLimit: 1,
    extraMembersPurchased: 0,
    aiTokensUsedThisMonth: 0,
    aiTokensLimit: 0,
    extraAiTokensPurchased: 0,
    aiTokensResetDate: null,
  };

  function account() {
    const { service, lookup } = makeService({ bonus: 2 });
    jest.spyOn(service, 'countForUser').mockResolvedValue(4);
    return { accountChannels: service, lookup };
  }

  it('AccountChannelsService.getUsage', async () => {
    const { accountChannels } = account();
    await expect(accountChannels.getUsage('user-1')).resolves.toEqual({
      used: 4,
      limit: 5,
      available: 1,
    });
  });

  it('UsageService.getWorkspaceUsage (GET /billing/workspaces/:id/usage, the connect guard)', async () => {
    const { accountChannels, lookup } = account();
    const usage = new UsageService(lookup as never, accountChannels);
    // One workspace_usage read per call: getWorkspaceUsage, canAddChannel.
    selectResults = [[STALE_USAGE_ROW], [STALE_USAGE_ROW]];

    const u = await usage.getWorkspaceUsage('ws-1');
    expect(u.channelsLimit).toBe(5);
    expect(u.channelsCount).toBe(4);
    expect(u.channelsAvailable).toBe(1);
    await expect(usage.canAddChannel('ws-1')).resolves.toBe(true);
  });

  it('DashboardService.getWorkspaceDashboard (also feeds the billing overview)', async () => {
    const { accountChannels, lookup } = account();
    const dashboard = new DashboardService(lookup as never, accountChannels);
    selectResults = [
      [{ id: 'ws-1', ownerId: 'user-1' }], // workspace
      [], // subscriptions: none, FREE
      [STALE_USAGE_ROW], // workspace_usage
    ];

    const d = await dashboard.getWorkspaceDashboard('ws-1');
    expect(d.usage?.channelsLimit).toBe(5);
    expect(d.usage?.channelsCount).toBe(4);
  });

  it('ChannelSummaryService (the Channels page header)', async () => {
    const { accountChannels } = account();
    const summary = new ChannelSummaryService(mockDb as never, accountChannels);
    const u = await (
      summary as unknown as {
        usageOf: (id: string) => Promise<{ limit: number; used: number }>;
      }
    ).usageOf('ws-1');
    expect(u).toEqual({ used: 4, limit: 5, available: 1 });
  });
});
