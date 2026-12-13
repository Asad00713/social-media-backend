import { TokenTrackingService } from '../../chatbot/services/token-tracking.service';
import { MaestroService } from './maestro.service';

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
 * `getUsage` feeds the Maestro panel's limit bar. Since the daily cap
 * (audit #9) `exceeded` can be true while the MONTH still has credits; the
 * panel needs to know which, or it says "your tokens reset on <next month>"
 * to someone who is back at midnight UTC.
 */
describe('MaestroService.getUsage', () => {
  function serviceFor(row: Record<string, unknown> | undefined) {
    const db = {
      query: {
        workspaceUsage: { findFirst: jest.fn().mockResolvedValue(row) },
      },
    };
    const tokens = new TokenTrackingService(
      db as never,
      { emit: jest.fn() } as never,
    );
    const svc = Object.create(MaestroService.prototype) as MaestroService;
    (svc as unknown as { tokens: TokenTrackingService }).tokens = tokens;
    return svc;
  }

  const today = new Date().toISOString().slice(0, 10);
  const base = {
    aiTokensLimit: 20_000,
    extraAiTokensPurchased: 0,
    aiTokensResetDate: new Date(Date.now() + 10 * 86_400_000),
    aiTokensDay: today,
  };

  it('says the DAY is what ran out when the month still has credits', async () => {
    const svc = serviceFor({
      ...base,
      aiTokensUsedThisMonth: 5_000,
      aiTokensUsedToday: 2_000,
    });
    const b = await svc.getUsage('ws-1');
    expect(b.exceeded).toBe(true);
    expect(b.limitedBy).toBe('daily');
    expect(b.remaining).toBe(15_000);
    const reset = new Date(b.dailyResetDate);
    expect(reset.getUTCHours()).toBe(0);
    expect(reset.getTime()).toBeGreaterThan(Date.now());
    expect(reset.getTime() - Date.now()).toBeLessThanOrEqual(86_400_000);
  });

  it('says the MONTH when both are out', async () => {
    const svc = serviceFor({
      ...base,
      aiTokensUsedThisMonth: 20_000,
      aiTokensUsedToday: 2_000,
    });
    expect((await svc.getUsage('ws-1')).limitedBy).toBe('monthly');
  });

  it('says nothing ran out under both limits', async () => {
    const svc = serviceFor({
      ...base,
      aiTokensUsedThisMonth: 100,
      aiTokensUsedToday: 100,
    });
    const b = await svc.getUsage('ws-1');
    expect(b.exceeded).toBe(false);
    expect(b.limitedBy).toBeNull();
  });
});
