import { AiUsageAlertsService, bellCopy } from './ai-usage-alerts.service';
import { assessAllowance, utcDay, type UsageCounters } from './daily-cap';

const WS = 'ws-1';
const NOW = new Date('2026-12-09T15:00:00.000Z');
const RESET = new Date('2027-01-01T00:00:00.000Z');

function counters(over: Partial<UsageCounters> = {}): UsageCounters {
  return {
    aiTokensLimit: 10_000,
    extraAiTokensPurchased: 0,
    aiTokensUsedThisMonth: 0,
    aiTokensUsedToday: 0,
    aiTokensDay: '2026-12-09',
    aiTokensResetDate: RESET,
    ...over,
  };
}

/**
 * A stand-in for `ai_usage_alerts`: a real UNIQUE on alert_key, so a second
 * claim of the same key loses exactly as `ON CONFLICT DO NOTHING RETURNING`
 * does in Postgres (proven against PG 17 for migration 0103).
 */
function harness(opts: { ownerId?: string | null } = {}) {
  const claimed = new Set<string>();
  const inserts: Array<Record<string, unknown>> = [];
  const db = {
    insert: jest.fn(() => ({
      values: (v: Record<string, unknown>) => ({
        onConflictDoNothing: () => ({
          returning: jest.fn(() => {
            inserts.push(v);
            const key = v.alertKey as string;
            if (claimed.has(key)) return Promise.resolve([]);
            claimed.add(key);
            return Promise.resolve([{ id: claimed.size }]);
          }),
        }),
      }),
    })),
    select: jest.fn(() => ({
      from: () => ({
        where: jest.fn(() =>
          Promise.resolve(
            opts.ownerId === null
              ? []
              : [{ ownerId: opts.ownerId ?? 'owner-1' }],
          ),
        ),
      }),
    })),
  };
  const notify = { notify: jest.fn().mockResolvedValue(undefined) };
  const emitter = { aiUsageAlert: jest.fn().mockResolvedValue({}) };
  const recipients = {
    workspace: jest.fn().mockResolvedValue({
      id: WS,
      name: 'Rehman Workspace',
      timezone: 'Asia/Karachi',
    }),
  };
  const links = {
    billing: jest.fn((ws: string) => `https://app/w/${ws}/settings/billing`),
  };
  const svc = new AiUsageAlertsService(
    db as never,
    notify as never,
    emitter as never,
    recipients as never,
    links as never,
  );
  return { svc, notify, emitter, claimed, inserts };
}

/** What the last notify call carried. */
function lastNotify(notify: { notify: jest.Mock }) {
  const calls = notify.notify.mock.calls as unknown[][];
  return calls[calls.length - 1][0] as {
    userId: string;
    event: string;
    email?: { props: { threshold: number } };
    bell: () => Promise<unknown>;
  };
}

describe('AiUsageAlertsService', () => {
  it('stays silent below 80%', async () => {
    const h = harness();
    await h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 799 }), NOW);
    expect(h.notify.notify).not.toHaveBeenCalled();
    expect(h.inserts).toHaveLength(0);
  });

  it('alerts the OWNER at 80% of the day, bell only', async () => {
    const h = harness();
    await h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 800 }), NOW);
    const n = lastNotify(h.notify);
    expect(n.userId).toBe('owner-1');
    expect(n.event).toBe('billing_alert');
    // Daily thresholds never email: a busy team would get one every day.
    expect(n.email).toBeUndefined();
  });

  it('alerts ONCE per threshold per day, however many charges cross it', async () => {
    // Past 80%, every later charge reaches the threshold again.
    const h = harness();
    await h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 800 }), NOW);
    await h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 850 }), NOW);
    await h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 900 }), NOW);
    expect(h.notify.notify).toHaveBeenCalledTimes(1);
  });

  it('alerts again the NEXT day', async () => {
    const h = harness();
    await h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 800 }), NOW);
    await h.svc.afterCharge(
      WS,
      counters({ aiTokensUsedToday: 800, aiTokensDay: '2026-12-10' }),
      new Date('2026-12-10T09:00:00.000Z'),
    );
    expect(h.notify.notify).toHaveBeenCalledTimes(2);
  });

  it('then alerts at 100% of the day, as a separate threshold', async () => {
    const h = harness();
    await h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 800 }), NOW);
    await h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 1_000 }), NOW);
    expect(h.notify.notify).toHaveBeenCalledTimes(2);
  });

  it('a jump from 70% to 100% sends ONE alert, the severe one, and still claims 80', async () => {
    const h = harness();
    await h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 1_000 }), NOW);
    expect(h.notify.notify).toHaveBeenCalledTimes(1);
    expect(h.claimed).toContain(`${WS}:day:2026-12-09:80`);
    expect(h.claimed).toContain(`${WS}:day:2026-12-09:100`);
    // ...so the 80 does not fire later today, out of order.
    await h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 1_010 }), NOW);
    expect(h.notify.notify).toHaveBeenCalledTimes(1);
  });

  it('emails at the MONTHLY 80% and 100%', async () => {
    const h = harness();
    await h.svc.afterCharge(
      WS,
      counters({ aiTokensUsedThisMonth: 8_000, aiTokensUsedToday: 10 }),
      NOW,
    );
    expect(lastNotify(h.notify).email?.props.threshold).toBe(80);
    await h.svc.afterCharge(
      WS,
      counters({ aiTokensUsedThisMonth: 10_000, aiTokensUsedToday: 20 }),
      NOW,
    );
    expect(lastNotify(h.notify).email?.props.threshold).toBe(100);
  });

  it('keys the month by its reset date, so next month alerts afresh', async () => {
    const h = harness();
    await h.svc.afterCharge(
      WS,
      counters({ aiTokensUsedThisMonth: 8_000, aiTokensUsedToday: 10 }),
      NOW,
    );
    expect(h.claimed).toContain(`${WS}:month:2027-01-01:80`);
  });

  it('when the month is out, does not also say "today is out"', async () => {
    const h = harness();
    await h.svc.afterCharge(
      WS,
      counters({ aiTokensUsedThisMonth: 10_000, aiTokensUsedToday: 1_000 }),
      NOW,
    );
    expect(h.notify.notify).toHaveBeenCalledTimes(1);
    expect(lastNotify(h.notify).email?.props.threshold).toBe(100);
  });

  it('never alerts a plan with no AI', async () => {
    const h = harness();
    await h.svc.afterCharge(WS, counters({ aiTokensLimit: 0 }), NOW);
    expect(h.notify.notify).not.toHaveBeenCalled();
  });

  it('says nothing for a workspace with no live owner', async () => {
    const h = harness({ ownerId: null });
    await h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 900 }), NOW);
    expect(h.notify.notify).not.toHaveBeenCalled();
  });

  it('never throws into the charge', async () => {
    const h = harness();
    h.notify.notify.mockRejectedValueOnce(new Error('queue down'));
    await expect(
      h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 900 }), NOW),
    ).resolves.toBeUndefined();
  });

  it('handles the charge event the meters emit', async () => {
    const h = harness();
    // `onCharged` reads the real clock, so the counter's day is TODAY's —
    // a fixed date here would pass today and fail tomorrow.
    await h.svc.onCharged({
      workspaceId: WS,
      counters: counters({
        aiTokensUsedToday: 900,
        aiTokensDay: utcDay(new Date()),
      }),
    });
    expect(h.notify.notify).toHaveBeenCalledTimes(1);
  });

  it('rings the bell through the emitter with the billing link', async () => {
    const h = harness();
    await h.svc.afterCharge(WS, counters({ aiTokensUsedToday: 1_000 }), NOW);
    await lastNotify(h.notify).bell();
    expect(h.emitter.aiUsageAlert).toHaveBeenCalledWith(
      'owner-1',
      "Today's AI credits are used up",
      expect.stringContaining('midnight UTC'),
      expect.objectContaining({
        priority: 'high',
        actionUrl: `/w/${WS}/settings/billing`,
      }),
    );
  });
});

describe('bellCopy', () => {
  const a = assessAllowance(
    counters({ aiTokensUsedThisMonth: 3_000, aiTokensUsedToday: 1_000 }),
    NOW,
  );

  it('a used-up day says the month still has credits', () => {
    const c = bellCopy({ scope: 'day', threshold: 100 }, a, 'Acme', 'UTC');
    expect(c.message).toContain('7,000 credits are left this month');
  });

  it('a used-up month names the day it starts over, in the workspace zone', () => {
    const c = bellCopy(
      { scope: 'month', threshold: 100 },
      a,
      'Acme',
      'Asia/Karachi',
    );
    expect(c.message).toContain('Jan 1, 2027');
  });
});
