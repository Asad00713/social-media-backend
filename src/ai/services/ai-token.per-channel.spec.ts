/* eslint-disable @typescript-eslint/require-await -- mocks are async to match the real signatures */
import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { utcDay } from '../../ai-usage/daily-cap';
import {
  AI_OPERATION_COSTS,
  AiTokenService,
  FIT_CHANNELS_COST,
  WRITE_CHANNELS_COST,
  perChannelCost,
} from './ai-token.service';

/**
 * Multi-channel operations cost a base plus a per-channel amount, charged
 * for the channels that SUCCEEDED. The check before the call asks for the
 * most it could cost (every channel succeeding), so a run that passes the
 * check can always be paid for.
 */

const WS = 'ws-1';

function service(usedThisMonth = 0, limit = 10_000) {
  const inserts: unknown[] = [];
  const db = {
    query: {
      workspace: {
        findFirst: jest.fn().mockResolvedValue({ ownerId: 'owner-1' }),
      },
      subscriptions: {
        findFirst: jest.fn().mockResolvedValue({
          status: 'active',
          plan: { aiTokensPerMonth: limit },
        }),
      },
      workspaceUsage: {
        findFirst: jest.fn().mockResolvedValue({
          workspaceId: WS,
          aiTokensLimit: limit,
          extraAiTokensPurchased: 0,
          aiTokensUsedThisMonth: usedThisMonth,
          aiTokensUsedToday: 0,
          aiTokensDay: utcDay(new Date()),
          aiTokensResetDate: new Date(Date.now() + 10 * 86_400_000),
        }),
      },
    },
    insert: jest.fn(() => ({
      values: jest.fn((v: unknown) => {
        inserts.push(v);
        return Promise.resolve(undefined);
      }),
    })),
  };
  const svc = new AiTokenService(db as never, { emit: jest.fn() } as never);
  const deduct = jest
    .spyOn(svc, 'deductTokens')
    .mockImplementation(async (_w, _u, _o, tokens) => ({
      success: true,
      tokensDeducted: tokens ?? 0,
      tokensRemaining: 0,
      monthlyLimit: limit,
      resetsAt: null,
    }));
  return { svc, deduct, inserts };
}

describe('per-channel costs', () => {
  it('are a base plus a per-channel amount, named constants', () => {
    expect(WRITE_CHANNELS_COST).toEqual({ base: 5, perChannel: 3 });
    expect(FIT_CHANNELS_COST).toEqual({ base: 3, perChannel: 3 });
    expect(perChannelCost('write_channels', 3)).toBe(14);
    expect(perChannelCost('fit_channels', 2)).toBe(9);
  });

  it('the flat table shows each base, so /ai/costs and old readers agree', () => {
    expect(AI_OPERATION_COSTS.write_channels).toBe(WRITE_CHANNELS_COST.base);
    expect(AI_OPERATION_COSTS.fit_channels).toBe(FIT_CHANNELS_COST.base);
  });
});

describe('executeWithTokens with a per-channel cost', () => {
  it('refuses when the balance covers the base but not every channel', async () => {
    // 10 left: enough for the base (5), not for 5 + 3 x 4 = 17.
    const { svc } = service(9_990);
    const run = jest.fn();
    await expect(
      svc.executeWithTokens(WS, 'u', 'write_channels', undefined, 's', run, {
        tokensRequired: perChannelCost('write_channels', 4),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(run).not.toHaveBeenCalled();
  });

  it('charges what the operation reports (the successful channels) and logs API tokens', async () => {
    const { svc, deduct, inserts } = service();
    const out = await svc.executeWithTokens(
      WS,
      'u',
      'write_channels',
      undefined,
      's',
      async () => ({
        result: 'ok',
        outputLength: 10,
        tokensUsed: perChannelCost('write_channels', 2),
        apiInputTokens: 1500,
        apiOutputTokens: 400,
      }),
      { tokensRequired: perChannelCost('write_channels', 3) },
    );
    expect(out.result).toBe('ok');
    expect(deduct).toHaveBeenCalledWith(WS, 'u', 'write_channels', 11);
    expect(inserts).toContainEqual(
      expect.objectContaining({
        operation: 'write_channels',
        tokensUsed: 11,
        success: true,
        apiInputTokens: 1500,
        apiOutputTokens: 400,
        platform: undefined,
      }),
    );
  });

  it('charges nothing when the operation throws', async () => {
    const { svc, deduct, inserts } = service();
    await expect(
      svc.executeWithTokens(
        WS,
        'u',
        'write_channels',
        undefined,
        's',
        () => Promise.reject(new BadGatewayException('all failed')),
        { tokensRequired: 14 },
      ),
    ).rejects.toBeInstanceOf(BadGatewayException);
    expect(deduct).not.toHaveBeenCalled();
    expect(inserts).toContainEqual(
      expect.objectContaining({ tokensUsed: 0, success: false }),
    );
  });

  it('an operation that reports no cost is charged its flat price, as before', async () => {
    const { svc, deduct } = service();
    await svc.executeWithTokens(
      WS,
      'u',
      'finish_draft',
      'x',
      's',
      async () => ({
        result: 'ok',
      }),
    );
    expect(deduct).toHaveBeenCalledWith(WS, 'u', 'finish_draft', 5);
  });
});
