/**
 * The bonus-channel reads in SubscriptionLookupService: `getBonusChannels`
 * itself, and the channel ceiling a billing change locks to
 * (`applyLimitsToAllWorkspaces` -> `applyAccountChannelLocks`). That second
 * one is a separate computation of the ceiling from `limitForUser`; if it
 * left the bonus out, a reset to FREE would lock the very channels the bonus
 * granted.
 */

const mockDb = {
  select: jest.fn(),
  update: jest.fn(),
};

jest.mock('../../drizzle/db', () => ({ db: mockDb }));

import { SubscriptionLookupService } from './subscription-lookup.service';

/* The fakes below stand in for drizzle's fluent builders, whose chain types are
   not expressible here — `any` is deliberate and confined to the fakes. */
/* eslint-disable @typescript-eslint/no-unsafe-return */

let selectResults: unknown[][];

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
    set: () => chain,
    where: () => Promise.resolve(undefined),
  };
  return chain;
}

const FREE_ROW = {
  channelsPerWorkspace: 3,
  membersPerWorkspace: 1,
  maxWorkspaces: 1,
  aiTokensPerMonth: 0,
  queuedPostsPerChannel: 10,
  storageBytesPerWorkspace: 524288000,
};
const BASIC_ROW = { ...FREE_ROW, channelsPerWorkspace: 5 };

const NO_ADDONS = {
  extraChannels: 0,
  extraMembers: 0,
  extraWorkspaces: 0,
  extraAiTokens: 0,
};

const ONE_WORKSPACE = [
  { id: 'ws-1', createdAt: new Date('2026-01-01T00:00:00Z') },
];

let service: SubscriptionLookupService;

beforeEach(() => {
  selectResults = [];
  mockDb.select.mockReset();
  mockDb.update.mockReset();
  mockDb.select.mockImplementation(() => makeSelectChain());
  mockDb.update.mockImplementation(() => makeUpdateChain());
  service = new SubscriptionLookupService();
});

describe('SubscriptionLookupService.getBonusChannels', () => {
  it('reads users.bonus_channels', async () => {
    selectResults = [[{ bonusChannels: 2 }]];
    await expect(service.getBonusChannels('user-1')).resolves.toBe(2);
  });

  it('is 0 for an unknown user', async () => {
    selectResults = [[]];
    await expect(service.getBonusChannels('nobody')).resolves.toBe(0);
  });

  it('never returns a negative bonus', async () => {
    selectResults = [[{ bonusChannels: -4 }]];
    await expect(service.getBonusChannels('user-1')).resolves.toBe(0);
  });
});

describe('applyLimitsToAllWorkspaces locks to the same ceiling limitForUser reports', () => {
  it('a reset to FREE keeps the bonus: ceiling FREE + add-ons + bonus', async () => {
    const locks = jest
      .spyOn(service, 'applyAccountChannelLocks')
      .mockResolvedValue(undefined);
    selectResults = [
      ONE_WORKSPACE, // listOwnedWorkspaces
      [FREE_ROW], // getPlanLimits('FREE')
      [{ bonusChannels: 2 }], // getBonusChannels
    ];

    await service.applyLimitsToAllWorkspaces('user-1', 'FREE', {
      ...NO_ADDONS,
      extraChannels: 1,
    });

    expect(locks).toHaveBeenCalledWith('user-1', 6);
  });

  it('a FREE account with bonus 0 locks to the plan as before', async () => {
    const locks = jest
      .spyOn(service, 'applyAccountChannelLocks')
      .mockResolvedValue(undefined);
    selectResults = [ONE_WORKSPACE, [FREE_ROW], [{ bonusChannels: 0 }]];

    await service.applyLimitsToAllWorkspaces('user-1', 'FREE', NO_ADDONS);

    expect(locks).toHaveBeenCalledWith('user-1', 3);
  });

  it('a paid plan ignores the bonus and does not even read it', async () => {
    const locks = jest
      .spyOn(service, 'applyAccountChannelLocks')
      .mockResolvedValue(undefined);
    const bonus = jest.spyOn(service, 'getBonusChannels').mockResolvedValue(2);
    selectResults = [ONE_WORKSPACE, [BASIC_ROW]];

    await service.applyLimitsToAllWorkspaces('user-1', 'BASIC', {
      ...NO_ADDONS,
      extraChannels: 1,
    });

    expect(locks).toHaveBeenCalledWith('user-1', 6);
    expect(bonus).not.toHaveBeenCalled();
  });

  it('UNLIMITED stays unlimited', async () => {
    const locks = jest
      .spyOn(service, 'applyAccountChannelLocks')
      .mockResolvedValue(undefined);
    jest.spyOn(service, 'getBonusChannels').mockResolvedValue(2);
    selectResults = [
      ONE_WORKSPACE,
      [{ ...FREE_ROW, channelsPerWorkspace: -1 }],
    ];

    await service.applyLimitsToAllWorkspaces('user-1', 'FREE', NO_ADDONS);

    expect(locks).toHaveBeenCalledWith('user-1', -1);
  });

  it('does not write the bonus into the cached workspace_usage.channels_limit', async () => {
    jest
      .spyOn(service, 'applyAccountChannelLocks')
      .mockResolvedValue(undefined);
    const written: Record<string, unknown>[] = [];
    mockDb.update.mockImplementation(() => {
      const chain: any = {
        set: (v: Record<string, unknown>) => {
          written.push(v);
          return chain;
        },
        where: () => Promise.resolve(undefined),
      };
      return chain;
    });
    selectResults = [ONE_WORKSPACE, [FREE_ROW], [{ bonusChannels: 2 }]];

    await service.applyLimitsToAllWorkspaces('user-1', 'FREE', NO_ADDONS);

    // The column stays the plan's BASE allowance (addon.service recovers the
    // base from it); the live ceiling is computed, never stored.
    expect(written[0].channelsLimit).toBe(3);
  });
});
