import { AiTokenService } from '../ai/services/ai-token.service';
import { TokenTrackingService } from '../chatbot/services/token-tracking.service';
import { utcDay } from './daily-cap';
import { AI_CREDITS_CHARGED } from './charge-events';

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
 * The daily cap must hold in BOTH meters (audit #9).
 *
 * There are two: `TokenTrackingService` (chatbot, Maestro) and
 * `AiTokenService` (drip, alt-text, first-week, executeWithTokens). They have
 * disagreed before — over `limit === 0`, and the permissive one guarded the
 * costlier feature. A cap enforced in one of them is not a cap.
 *
 * Every row below is a Basic workspace: 10,000 a month → 1,000 a day.
 */

const WS = 'ws-1';
const TODAY = utcDay(new Date());

function usageRow(over: Record<string, unknown> = {}) {
  return {
    workspaceId: WS,
    aiTokensLimit: 10_000,
    extraAiTokensPurchased: 0,
    aiTokensUsedThisMonth: 1_000,
    aiTokensUsedToday: 1_000,
    aiTokensDay: TODAY,
    aiTokensResetDate: new Date(Date.now() + 10 * 86_400_000),
    ...over,
  };
}

/** A drizzle `update().set().where().returning()` chain that records `set`. */
function updateChain(returned: unknown) {
  const sets: Array<Record<string, unknown>> = [];
  const update = jest.fn(() => ({
    set: (v: Record<string, unknown>) => {
      sets.push(v);
      return {
        where: () => ({ returning: jest.fn().mockResolvedValue([returned]) }),
      };
    },
  }));
  return { update, sets };
}

/** The EventEmitter2 the meters emit on; the alerts listen elsewhere. */
function events() {
  return { emit: jest.fn() };
}

describe('TokenTrackingService (chatbot, Maestro)', () => {
  function tracking(row: unknown) {
    const a = events();
    const chain = updateChain(row);
    const db = {
      query: {
        workspaceUsage: { findFirst: jest.fn().mockResolvedValue(row) },
      },
      update: chain.update,
      insert: jest.fn(() => ({
        values: jest.fn().mockResolvedValue(undefined),
      })),
    };
    return {
      svc: new TokenTrackingService(db as never, a as never),
      events: a,
      sets: chain.sets,
    };
  }

  it('refuses on the DAILY limit while the month still has credits', async () => {
    const { svc } = tracking(usageRow());
    const status = await svc.checkBudget(WS);
    expect(status.exceeded).toBe(true);
    expect(status.reason).toBe('daily');
    // The meter still shows the month: 9,000 left of 10,000.
    expect(status.remaining).toBe(9_000);
    expect(status.daily).toMatchObject({ used: 1_000, limit: 1_000 });
  });

  it('says it is TODAY\'s credits, not "wait for the monthly reset"', async () => {
    const { svc } = tracking(usageRow());
    const status = await svc.checkBudget(WS);
    expect(status.message).toContain("today's");
    expect(status.message).toContain('midnight UTC');
  });

  it("lifts with the UTC day: yesterday's spend does not count", async () => {
    const { svc } = tracking(usageRow({ aiTokensDay: '2000-01-01' }));
    const status = await svc.checkBudget(WS);
    expect(status.exceeded).toBe(false);
    expect(status.message).toBeNull();
  });

  it('getUsageSummary gives the SAME verdict as checkBudget', async () => {
    // The UI meter reads one, the send path the other.
    const { svc } = tracking(usageRow());
    const [budget, summary] = await Promise.all([
      svc.checkBudget(WS),
      svc.getUsageSummary(WS),
    ]);
    expect(summary.exceeded).toBe(budget.exceeded);
    expect(summary.reason).toBe(budget.reason);
    expect(summary.daily).toEqual(budget.daily);
  });

  it('moves the day counter in the SAME update as the month counter', async () => {
    // Two statements could drift; one cannot.
    const { svc, sets } = tracking(usageRow());
    await svc.recordUsage(WS, 'u-1', 40, 'maestro');
    expect(sets).toHaveLength(1);
    expect(Object.keys(sets[0]).sort()).toEqual(
      ['aiTokensDay', 'aiTokensUsedThisMonth', 'aiTokensUsedToday'].sort(),
    );
    expect(sets[0].aiTokensDay).toBe(TODAY);
  });

  it('announces the charge, with the row the UPDATE returned', async () => {
    const row = usageRow();
    const { svc, events: e } = tracking(row);
    await svc.recordUsage(WS, 'u-1', 40, 'maestro');
    expect(e.emit).toHaveBeenCalledWith(AI_CREDITS_CHARGED, {
      workspaceId: WS,
      counters: row,
      chargedAt: expect.any(Date) as Date,
    });
  });

  it('BYOK: charges nothing, counts nothing, alerts nothing', async () => {
    // Its turns are paid on the workspace's own key; a cap protects nobody.
    const { svc, sets, events: e } = tracking(usageRow());
    await svc.recordUsage(WS, 'u-1', 40, 'maestro', undefined, {
      billable: false,
    });
    expect(sets).toHaveLength(0);
    expect(e.emit).not.toHaveBeenCalled();
  });
});

describe('AiTokenService (drip, alt-text, first-week, executeWithTokens)', () => {
  function tokens(row: unknown) {
    const a = events();
    const chain = updateChain(row);
    const db = {
      query: {
        workspace: {
          findFirst: jest.fn().mockResolvedValue({ ownerId: 'owner-1' }),
        },
        subscriptions: {
          findFirst: jest.fn().mockResolvedValue({
            status: 'active',
            plan: { aiTokensPerMonth: 10_000 },
          }),
        },
        workspaceUsage: { findFirst: jest.fn().mockResolvedValue(row) },
      },
      update: chain.update,
      insert: jest.fn(() => ({
        values: jest.fn().mockResolvedValue(undefined),
      })),
    };
    return {
      svc: new AiTokenService(db as never, a as never),
      events: a,
      sets: chain.sets,
    };
  }

  it('refuses on the DAILY limit while the month still has credits', async () => {
    const { svc } = tokens(usageRow());
    const check = await svc.checkTokens(WS, 'generate_caption');
    expect(check.hasAccess).toBe(false);
    expect(check.limitedBy).toBe('daily');
    expect(check.message).toContain("today's");
  });

  it('caps tokensAvailable by the day — the field DRIP reads', async () => {
    // ⚠ drip.processor checks `budget.tokensAvailable < dripCost`, never
    // `hasAccess`. Capping only hasAccess would leave drip uncapped.
    const { svc } = tokens(usageRow({ aiTokensUsedToday: 900 }));
    const check = await svc.checkTokens(WS, 'generate_caption');
    expect(check.tokensAvailable).toBe(100); // the day's 100, not the month's 9,000
    expect(check.dailyLimit).toBe(1_000);
    expect(check.usedToday).toBe(900);
  });

  it('names the MONTH when the month is what ran out', async () => {
    const { svc } = tokens(
      usageRow({ aiTokensUsedThisMonth: 10_000, aiTokensUsedToday: 0 }),
    );
    const check = await svc.checkTokens(WS, 'generate_caption');
    expect(check.limitedBy).toBe('monthly');
  });

  it('lets a workspace with room on both through, with no limitedBy', async () => {
    const { svc } = tokens(usageRow({ aiTokensUsedToday: 10 }));
    const check = await svc.checkTokens(WS, 'generate_caption');
    expect(check.hasAccess).toBe(true);
    expect(check.limitedBy).toBeNull();
    expect(check.message).toBeUndefined();
  });

  it('moves the day counter in the SAME update as the month counter', async () => {
    const { svc, sets } = tokens(usageRow());
    await svc.deductTokens(WS, 'u-1', 'generate_drip_content', 30);
    expect(sets).toHaveLength(1);
    expect(sets[0]).toHaveProperty('aiTokensUsedThisMonth');
    expect(sets[0]).toHaveProperty('aiTokensUsedToday');
    expect(sets[0].aiTokensDay).toBe(TODAY);
  });

  it('announces the charge, with the row the UPDATE returned', async () => {
    const row = usageRow();
    const { svc, events: e } = tokens(row);
    await svc.deductTokens(WS, 'u-1', 'generate_drip_content', 30);
    expect(e.emit).toHaveBeenCalledWith(AI_CREDITS_CHARGED, {
      workspaceId: WS,
      counters: row,
      chargedAt: expect.any(Date) as Date,
    });
  });
});
