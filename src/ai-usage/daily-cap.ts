/**
 * The daily AI-credit cap, as pure functions both meters share.
 *
 * ## Why one file
 *
 * There are two meters — `TokenTrackingService.checkBudget` (chatbot,
 * Maestro) and `AiTokenService.checkTokens` (drip, alt-text, first-week,
 * `executeWithTokens`) — and they have disagreed before: they once decided
 * `limit === 0` in opposite directions, and the permissive one guarded the
 * costlier feature. A daily cap written twice would drift the same way, so
 * every number here is computed once, and both meters call it.
 *
 * ## The rule (docs/maestro/daily-cap-plan.md)
 *
 * The day's limit is a share of the workspace's MONTHLY allowance — plan
 * credits plus purchased extras, the total the monthly check already uses —
 * with a floor:
 *
 *   daily = max(DAILY_FLOOR, ceil(monthly × DAILY_SHARE))
 *
 * 10% of a 30-day month is 3× an average day: room for a heavy day, none to
 * burn the month in one. Derived, not stored: `workspace_usage` caches plan
 * limits, and a cached daily column would be one more value to go stale.
 *
 * A monthly allowance of 0 gives a daily limit of 0 — never "unlimited". That
 * reading of 0 is the bug that once made Maestro free.
 *
 * The day is the UTC calendar day, as Lovable and most metered tools do.
 */

export const DAILY_SHARE = 0.1;
export const DAILY_FLOOR = 100;
/**
 * Whether the daily limit refuses AI and raises daily alerts. OFF by default
 * since 2026-12-13 (owner: 10% of the month a day was too little), so only
 * the monthly allowance limits AI. `AI_DAILY_CAP_ENABLED=true` turns it back
 * on without a code change. Read per call so a restart with a new value (or a
 * test) never sees a stale answer. Today's spend is counted either way.
 */
export function dailyCapEnforced(): boolean {
  return process.env.AI_DAILY_CAP_ENABLED === 'true';
}

/** The counters a usage row carries; the shape `workspace_usage` stores. */
export interface UsageCounters {
  aiTokensLimit: number;
  extraAiTokensPurchased: number;
  aiTokensUsedThisMonth: number;
  aiTokensUsedToday: number;
  /** `YYYY-MM-DD`, the UTC day `aiTokensUsedToday` counts. Null = never charged. */
  aiTokensDay: string | null;
  aiTokensResetDate: Date | null;
}

export type AllowanceReason = 'monthly' | 'daily';

export interface PeriodAllowance {
  used: number;
  limit: number;
  remaining: number;
}

export interface Allowance {
  monthly: PeriodAllowance & { resetsAt: Date | null };
  daily: PeriodAllowance & { resetsAt: Date };
  /** What a request can spend right now: the smaller of the two. */
  remaining: number;
  exceeded: boolean;
  /** Which limit is binding when exceeded; the MONTHLY one wins a tie. */
  reason: AllowanceReason | null;
}

/** The UTC calendar day of `now`, as `YYYY-MM-DD`. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** The next 00:00 UTC after `now` — when the daily counter starts over. */
export function nextUtcMidnight(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
}

/** The day's limit for a monthly allowance. 0 stays 0. */
export function dailyLimit(monthlyAllowance: number): number {
  if (monthlyAllowance <= 0) return 0;
  return Math.max(DAILY_FLOOR, Math.ceil(monthlyAllowance * DAILY_SHARE));
}

/**
 * Credits spent today. A row whose day is not today spent nothing today — the
 * counter is only reset by the next charge, so a stale value is normal.
 */
export function usedToday(
  row: Pick<UsageCounters, 'aiTokensUsedToday' | 'aiTokensDay'>,
  now: Date,
): number {
  return row.aiTokensDay === utcDay(now) ? row.aiTokensUsedToday : 0;
}

export function assessAllowance(row: UsageCounters, now: Date): Allowance {
  const monthlyLimit = row.aiTokensLimit + row.extraAiTokensPurchased;
  const monthlyUsed = row.aiTokensUsedThisMonth;
  const monthlyRemaining = Math.max(0, monthlyLimit - monthlyUsed);

  const dayLimit = dailyLimit(monthlyLimit);
  const dayUsed = usedToday(row, now);
  const dayRemaining = Math.max(0, dayLimit - dayUsed);

  // `>=`, not `>`: a limit reached is a limit exceeded, and a 0 limit is no
  // budget at all.
  const monthlyOut = monthlyUsed >= monthlyLimit;
  // The daily cap is OFF (owner, 2026-12-13: 10% of the month a day was too
  // little). Today's spend is still counted and reported, but only the
  // monthly allowance refuses. See dailyCapEnforced().
  const enforceDaily = dailyCapEnforced();
  const dailyOut = enforceDaily && dayUsed >= dayLimit;

  return {
    monthly: {
      used: monthlyUsed,
      limit: monthlyLimit,
      remaining: monthlyRemaining,
      resetsAt: row.aiTokensResetDate,
    },
    daily: {
      used: dayUsed,
      limit: dayLimit,
      remaining: dayRemaining,
      resetsAt: nextUtcMidnight(now),
    },
    remaining: enforceDaily
      ? Math.min(monthlyRemaining, dayRemaining)
      : monthlyRemaining,
    exceeded: monthlyOut || dailyOut,
    // The monthly limit wins a tie: waiting for tomorrow would not help.
    reason: monthlyOut ? 'monthly' : dailyOut ? 'daily' : null,
  };
}

/**
 * What to tell a person who has been refused. Every refusal names the limit
 * that bound and when it lifts — the old message always said "wait for the
 * monthly reset", which is false on a day the DAILY limit bound.
 */
export function refusalMessage(a: Allowance): string {
  if (a.reason === 'daily') {
    return (
      `You've used today's ${a.daily.limit.toLocaleString('en-US')} AI credits. ` +
      `Your allowance starts over at midnight UTC; ` +
      `${a.monthly.remaining.toLocaleString('en-US')} credits are left this month.`
    );
  }
  if (a.monthly.limit === 0) {
    return 'Your plan does not include AI credits. Upgrade your plan to use AI.';
  }
  return (
    `You've used all ${a.monthly.limit.toLocaleString('en-US')} AI credits for this month. ` +
    `Upgrade your plan or buy more credits to continue.`
  );
}

export const ALERT_THRESHOLDS = [80, 100] as const;
export type AlertThreshold = (typeof ALERT_THRESHOLDS)[number];

/** The thresholds `used` has reached against `limit`. None for a 0 limit. */
export function thresholdsReached(
  used: number,
  limit: number,
): AlertThreshold[] {
  if (limit <= 0) return [];
  // Integer maths: `used * 100 >= limit * t` avoids 0.8 * limit rounding.
  return ALERT_THRESHOLDS.filter((t) => used * 100 >= limit * t);
}
