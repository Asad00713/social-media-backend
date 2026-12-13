import {
  assessAllowance,
  dailyCapEnforced,
  type UsageCounters,
} from './daily-cap';

/**
 * The daily cap is OFF unless AI_DAILY_CAP_ENABLED is exactly 'true' (owner,
 * 2026-12-13). Off, only the monthly allowance refuses AI, and no daily alert
 * goes out. The cap's own behaviour is covered with it on in daily-cap.spec.
 */
const NOW = new Date('2026-12-09T12:00:00.000Z');

function counters(over: Partial<UsageCounters> = {}): UsageCounters {
  return {
    aiTokensLimit: 10_000,
    extraAiTokensPurchased: 0,
    aiTokensUsedThisMonth: 2_000,
    aiTokensResetDate: new Date('2027-01-01T00:00:00.000Z'),
    aiTokensUsedToday: 2_000,
    aiTokensDay: '2026-12-09',
    ...over,
  } as UsageCounters;
}

const prev = process.env.AI_DAILY_CAP_ENABLED;
afterEach(() => {
  if (prev === undefined) delete process.env.AI_DAILY_CAP_ENABLED;
  else process.env.AI_DAILY_CAP_ENABLED = prev;
});

describe('daily cap switched off (default)', () => {
  it.each([undefined, '', 'false', 'TRUE', '1', 'yes'])(
    'is off for AI_DAILY_CAP_ENABLED=%p',
    (value) => {
      if (value === undefined) delete process.env.AI_DAILY_CAP_ENABLED;
      else process.env.AI_DAILY_CAP_ENABLED = value;
      expect(dailyCapEnforced()).toBe(false);
    },
  );

  it('a day spent past the old 10% limit is not refused; the month still has room', () => {
    delete process.env.AI_DAILY_CAP_ENABLED;
    // 2,000 today against a would-be daily limit of 1,000.
    const a = assessAllowance(counters(), NOW);
    expect(a.exceeded).toBe(false);
    expect(a.reason).toBeNull();
    expect(a.remaining).toBe(8_000);
  });

  it('the monthly allowance still refuses', () => {
    delete process.env.AI_DAILY_CAP_ENABLED;
    const a = assessAllowance(counters({ aiTokensUsedThisMonth: 10_000 }), NOW);
    expect(a.exceeded).toBe(true);
    expect(a.reason).toBe('monthly');
  });

  it('switched back on, the day refuses again', () => {
    process.env.AI_DAILY_CAP_ENABLED = 'true';
    const a = assessAllowance(counters(), NOW);
    expect(a.exceeded).toBe(true);
    expect(a.reason).toBe('daily');
  });
});
