import {
  assessAllowance,
  DAILY_FLOOR,
  dailyLimit,
  nextUtcMidnight,
  refusalMessage,
  thresholdsReached,
  usedToday,
  utcDay,
  type UsageCounters,
} from './daily-cap';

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

// Pinned. A wall-clock "now" in a rolling-window test passes on the day it
// is written and fails weeks later.
const NOW = new Date('2026-12-09T15:30:00.000Z');

function row(over: Partial<UsageCounters> = {}): UsageCounters {
  return {
    aiTokensLimit: 10_000,
    extraAiTokensPurchased: 0,
    aiTokensUsedThisMonth: 0,
    aiTokensUsedToday: 0,
    aiTokensDay: '2026-12-09',
    aiTokensResetDate: new Date('2027-01-01T00:00:00.000Z'),
    ...over,
  };
}

describe('the UTC day', () => {
  it('is the UTC date, not the server-local one', () => {
    // 23:30 in Karachi on the 9th is still the 9th in UTC until 05:00 PKT.
    expect(utcDay(new Date('2026-12-09T23:59:59.999Z'))).toBe('2026-12-09');
    expect(utcDay(new Date('2026-12-10T00:00:00.000Z'))).toBe('2026-12-10');
  });

  it('starts over at the next 00:00 UTC, across a month and a year', () => {
    expect(nextUtcMidnight(NOW).toISOString()).toBe('2026-12-10T00:00:00.000Z');
    expect(
      nextUtcMidnight(new Date('2026-12-31T22:00:00Z')).toISOString(),
    ).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('dailyLimit', () => {
  it('is 10% of the monthly allowance', () => {
    expect(dailyLimit(10_000)).toBe(1_000);
    expect(dailyLimit(20_000)).toBe(2_000);
    expect(dailyLimit(50_000)).toBe(5_000);
  });

  it('never drops below the floor, so a small allowance stays usable', () => {
    // Free is 100 a month and the first-week run spends ~33 in one go: a 10%
    // daily limit of 10 would break onboarding on day one.
    expect(dailyLimit(100)).toBe(DAILY_FLOOR);
    expect(dailyLimit(500)).toBe(DAILY_FLOOR);
  });

  it('rounds UP, so the cap never undercuts the stated share', () => {
    expect(dailyLimit(10_005)).toBe(1_001);
  });

  it('keeps 0 as no budget — never as unlimited', () => {
    // `limit === 0` once meant UNLIMITED for Maestro. The floor must not turn
    // a plan with no AI into one with 100 a day.
    expect(dailyLimit(0)).toBe(0);
    expect(dailyLimit(-5)).toBe(0);
  });
});

describe('usedToday', () => {
  it('counts the stored value when it is from today', () => {
    expect(usedToday(row({ aiTokensUsedToday: 420 }), NOW)).toBe(420);
  });

  it("treats yesterday's counter as nothing spent today", () => {
    // There is no reset job: the next charge restarts the counter, so a stale
    // day is the normal state of an idle workspace in the morning.
    expect(
      usedToday(
        row({ aiTokensUsedToday: 999, aiTokensDay: '2026-12-08' }),
        NOW,
      ),
    ).toBe(0);
  });

  it('treats a never-charged row (null day) as nothing spent', () => {
    // Every row is in this state the moment migration 0103 ships.
    expect(
      usedToday(row({ aiTokensUsedToday: 0, aiTokensDay: null }), NOW),
    ).toBe(0);
  });
});

describe('assessAllowance', () => {
  it('lets a workspace with room on both limits through', () => {
    const a = assessAllowance(
      row({ aiTokensUsedThisMonth: 3_000, aiTokensUsedToday: 200 }),
      NOW,
    );
    expect(a.exceeded).toBe(false);
    expect(a.reason).toBeNull();
    expect(a.remaining).toBe(800); // the day binds: 1000 - 200 < 10000 - 3000
  });

  it('refuses on the DAILY limit while the month still has credits', () => {
    // The audit's whole point: a month must not burn in a day.
    const a = assessAllowance(
      row({ aiTokensUsedThisMonth: 1_000, aiTokensUsedToday: 1_000 }),
      NOW,
    );
    expect(a.exceeded).toBe(true);
    expect(a.reason).toBe('daily');
    expect(a.monthly.remaining).toBe(9_000);
    expect(a.remaining).toBe(0);
  });

  it('refuses at EXACTLY the limit, not one credit past it', () => {
    const atDay = assessAllowance(row({ aiTokensUsedToday: 1_000 }), NOW);
    const underDay = assessAllowance(row({ aiTokensUsedToday: 999 }), NOW);
    expect(atDay.exceeded).toBe(true);
    expect(underDay.exceeded).toBe(false);
  });

  it("lets yesterday's spend lift at midnight UTC", () => {
    const a = assessAllowance(
      row({ aiTokensUsedToday: 1_000, aiTokensDay: '2026-12-08' }),
      NOW,
    );
    expect(a.exceeded).toBe(false);
    expect(a.daily.used).toBe(0);
  });

  it('names the MONTHLY limit when both are out — tomorrow would not help', () => {
    const a = assessAllowance(
      row({ aiTokensUsedThisMonth: 10_000, aiTokensUsedToday: 1_000 }),
      NOW,
    );
    expect(a.reason).toBe('monthly');
  });

  it('grows the day with PURCHASED credits, so buying more is not a refusal', () => {
    const a = assessAllowance(
      row({ extraAiTokensPurchased: 10_000, aiTokensUsedToday: 1_500 }),
      NOW,
    );
    expect(a.daily.limit).toBe(2_000);
    expect(a.exceeded).toBe(false);
  });

  it('refuses a plan with no AI at all, on the monthly reason', () => {
    const a = assessAllowance(row({ aiTokensLimit: 0 }), NOW);
    expect(a.exceeded).toBe(true);
    expect(a.reason).toBe('monthly');
    expect(a.daily.limit).toBe(0);
  });

  it('says when the day lifts', () => {
    const a = assessAllowance(row(), NOW);
    expect(a.daily.resetsAt.toISOString()).toBe('2026-12-10T00:00:00.000Z');
  });
});

describe('refusalMessage', () => {
  it('on a daily refusal, says the DAY ran out and that the month has not', () => {
    const msg = refusalMessage(
      assessAllowance(
        row({ aiTokensUsedThisMonth: 1_000, aiTokensUsedToday: 1_000 }),
        NOW,
      ),
    );
    expect(msg).toContain("today's 1,000");
    expect(msg).toContain('midnight UTC');
    expect(msg).toContain('9,000');
    // The old copy told everyone to wait for the monthly reset — false here.
    expect(msg).not.toMatch(/this month\. Upgrade/);
  });

  it('on a monthly refusal, does not promise tomorrow', () => {
    const msg = refusalMessage(
      assessAllowance(row({ aiTokensUsedThisMonth: 10_000 }), NOW),
    );
    expect(msg).toContain('for this month');
    expect(msg).not.toContain('midnight');
  });

  it('on a plan without AI, says so instead of "you used them all"', () => {
    const msg = refusalMessage(assessAllowance(row({ aiTokensLimit: 0 }), NOW));
    expect(msg).toContain('does not include AI');
  });
});

describe('thresholdsReached', () => {
  it('is empty below 80%', () => {
    expect(thresholdsReached(799, 1_000)).toEqual([]);
  });

  it('reaches 80 at exactly 80%', () => {
    expect(thresholdsReached(800, 1_000)).toEqual([80]);
  });

  it('reaches both at 100% and past it', () => {
    expect(thresholdsReached(1_000, 1_000)).toEqual([80, 100]);
    expect(thresholdsReached(1_250, 1_000)).toEqual([80, 100]);
  });

  it('does not round its way to an early alert', () => {
    // 0.8 * 1003 = 802.4. Rounding the line to 802 fires one credit early;
    // the true 80% line is 803. (1001 hid this: 800.8 rounds UP to 801, so a
    // rounding formula agreed with the right answer by coincidence — that
    // test survived the mutation that rounds.)
    expect(thresholdsReached(802, 1_003)).toEqual([]);
    expect(thresholdsReached(803, 1_003)).toEqual([80]);
    expect(thresholdsReached(800, 1_001)).toEqual([]);
    expect(thresholdsReached(801, 1_001)).toEqual([80]);
  });

  it('never alerts against a 0 limit', () => {
    // No-AI plans would otherwise be told they are at "100%" on every call.
    expect(thresholdsReached(0, 0)).toEqual([]);
    expect(thresholdsReached(5, 0)).toEqual([]);
  });
});
