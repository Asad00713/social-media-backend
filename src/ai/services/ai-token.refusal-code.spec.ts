import {
  BadRequestException,
  ForbiddenException,
  HttpException,
} from '@nestjs/common';
import { utcDay } from '../../ai-usage/daily-cap';
import {
  AI_CREDITS_EXHAUSTED_CODE,
  AI_DAILY_CAP_CODE,
  AI_NOT_IN_PLAN_CODE,
  AiTokenService,
} from './ai-token.service';

// These specs cover the daily cap itself, so they run with it switched on
// (it is off by default since 2026-12-13; see dailyCapEnforced()).
const prevDailyCapEnv = process.env.AI_DAILY_CAP_ENABLED;
beforeAll(() => {
  process.env.AI_DAILY_CAP_ENABLED = 'true';
});
afterAll(() => {
  if (prevDailyCapEnv === undefined) delete process.env.AI_DAILY_CAP_ENABLED;
  else process.env.AI_DAILY_CAP_ENABLED = prevDailyCapEnv;
});

/**
 * A refused AI call names WHICH limit refused it.
 *
 * The AI writers (composer, inbox, alt text) went live without Maestro, and
 * each has to tell "this month's credits are gone, upgrade" apart from
 * "today's credits are gone, come back tomorrow". The message text differs,
 * but a client should not branch on prose: the refusal carries a `code`.
 *
 * The STATUS and the MESSAGE are unchanged — existing clients match on both —
 * and so is every number that decides whether a call is refused.
 */

const WS = 'ws-1';
const TODAY = utcDay(new Date());

function usageRow(over: Record<string, unknown> = {}) {
  return {
    workspaceId: WS,
    aiTokensLimit: 10_000,
    extraAiTokensPurchased: 0,
    aiTokensUsedThisMonth: 1_000,
    aiTokensUsedToday: 0,
    aiTokensDay: TODAY,
    aiTokensResetDate: new Date(Date.now() + 10 * 86_400_000),
    ...over,
  };
}

function service(row: unknown, aiTokensPerMonth = 10_000) {
  const db = {
    query: {
      workspace: {
        findFirst: jest.fn().mockResolvedValue({ ownerId: 'owner-1' }),
      },
      subscriptions: {
        findFirst: jest.fn().mockResolvedValue({
          status: 'active',
          plan: { aiTokensPerMonth },
        }),
      },
      workspaceUsage: { findFirst: jest.fn().mockResolvedValue(row) },
    },
    insert: jest.fn(() => ({
      values: jest.fn().mockResolvedValue(undefined),
    })),
  };
  return new AiTokenService(db as never, { emit: jest.fn() } as never);
}

async function refusal(svc: AiTokenService, run: jest.Mock) {
  try {
    await svc.executeWithTokens(WS, 'u-1', 'generate_caption', 'x', 's', run);
  } catch (e) {
    const ex = e as HttpException;
    return {
      ex,
      status: ex.getStatus(),
      body: ex.getResponse() as { code?: string; message?: string },
    };
  }
  throw new Error('expected a refusal');
}

describe('AiTokenService refusal codes', () => {
  it("the DAILY cap: 400, today's message, code AI_DAILY_CAP", async () => {
    const run = jest.fn();
    const r = await refusal(
      service(usageRow({ aiTokensUsedToday: 1_000 })),
      run,
    );
    expect(r.ex).toBeInstanceOf(BadRequestException);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('AI_DAILY_CAP');
    expect(AI_DAILY_CAP_CODE).toBe('AI_DAILY_CAP');
    expect(r.ex.message).toContain("today's");
    expect(run).not.toHaveBeenCalled();
  });

  it('the MONTH: 400, the unchanged "Insufficient tokens" message, code AI_CREDITS_EXHAUSTED', async () => {
    const run = jest.fn();
    const r = await refusal(
      service(usageRow({ aiTokensUsedThisMonth: 10_000 })),
      run,
    );
    expect(r.ex).toBeInstanceOf(BadRequestException);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('AI_CREDITS_EXHAUSTED');
    expect(AI_CREDITS_EXHAUSTED_CODE).toBe('AI_CREDITS_EXHAUSTED');
    // The frontend's older check reads this exact phrase; it must survive.
    expect(r.ex.message).toMatch(/^Insufficient tokens/);
    expect(run).not.toHaveBeenCalled();
  });

  it('a plan with no AI: 403, code AI_NOT_IN_PLAN', async () => {
    const run = jest.fn();
    const r = await refusal(service(usageRow(), 0), run);
    expect(r.ex).toBeInstanceOf(ForbiddenException);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('AI_NOT_IN_PLAN');
    expect(AI_NOT_IN_PLAN_CODE).toBe('AI_NOT_IN_PLAN');
    expect(run).not.toHaveBeenCalled();
  });

  it('room on both: the operation runs (nothing about the check loosened)', async () => {
    const svc = service(usageRow({ aiTokensUsedToday: 10 }));
    const deduct = jest
      .spyOn(svc, 'deductTokens')
      .mockResolvedValue({ success: true } as never);
    const run = jest.fn().mockResolvedValue({ result: 'ok' });
    const out = await svc.executeWithTokens(
      WS,
      'u-1',
      'generate_caption',
      'x',
      's',
      run,
    );
    expect(out.result).toBe('ok');
    expect(run).toHaveBeenCalledTimes(1);
    expect(deduct).toHaveBeenCalledTimes(1);
  });
});
