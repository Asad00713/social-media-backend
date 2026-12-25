import { isQuiet, openStart, planDays, type DayPlanInput } from './day-plan';

const quietHours = { enabled: true, from: '21:00', to: '09:00' };
const base: DayPlanInput = {
  people: 600,
  perDay: 250,
  startAt: new Date('2026-12-24T10:00:00Z'),
  timeZone: 'UTC',
  quietHours,
  others: {},
  usedBefore: 0,
  offerEnd: { on: null, at: null },
};
const counts = (over: Partial<DayPlanInput>) =>
  planDays({ ...base, ...over }).days.map((d) => d.people);

describe('quiet hours', () => {
  it('crosses midnight, and ends on the minute', () => {
    expect(isQuiet('23:30', quietHours)).toBe(true);
    expect(isQuiet('08:59', quietHours)).toBe(true);
    expect(isQuiet('09:00', quietHours)).toBe(false);
    expect(isQuiet('23:30', { ...quietHours, enabled: false })).toBe(false);
  });

  it('moves a late start to 10:00 the next morning', () => {
    const at = openStart(new Date('2026-12-24T22:00:00Z'), 'UTC', quietHours);
    expect(at.toISOString()).toBe('2026-12-25T10:00:00.000Z');
  });

  it('moves a start after midnight to 10:00 the same day', () => {
    const at = openStart(new Date('2026-12-25T02:00:00Z'), 'UTC', quietHours);
    expect(at.toISOString()).toBe('2026-12-25T10:00:00.000Z');
  });

  it("reads the clock in the workspace's zone", () => {
    // 17:00 UTC is 22:00 in Karachi; 10:00 there is 05:00 UTC.
    const at = openStart(
      new Date('2026-12-24T17:00:00Z'),
      'Asia/Karachi',
      quietHours,
    );
    expect(at.toISOString()).toBe('2026-12-25T05:00:00.000Z');
  });

  it('uses the end of the quiet hours when that is after 10:00', () => {
    const at = openStart(new Date('2026-12-24T08:00:00Z'), 'UTC', {
      enabled: true,
      from: '22:00',
      to: '12:00',
    });
    expect(at.toISOString()).toBe('2026-12-24T12:00:00.000Z');
  });
});

describe('planDays', () => {
  it('fills each day to the limit', () => {
    const plan = planDays(base);
    expect(plan.days.map((d) => d.people)).toEqual([250, 250, 100]);
    expect(plan.endsOn).toBe('2026-12-26');
    expect(plan.isMovedByQuietHours).toBe(false);
  });

  it('sends everything in one day without a limit', () => {
    expect(counts({ perDay: null })).toEqual([600]);
  });

  it('leaves room for other campaigns and for what already went out', () => {
    expect(counts({ others: { '2026-12-25': 200 }, usedBefore: 50 })).toEqual([
      200, 50, 250, 100,
    ]);
  });

  it('keeps a day another campaign fills, with nobody on it', () => {
    expect(counts({ people: 300, others: { '2026-12-25': 400 } })).toEqual([
      250, 0, 50,
    ]);
  });

  it('counts the people reached after the offer ends', () => {
    const plan = planDays({
      ...base,
      offerEnd: { on: '2026-12-25', at: null },
    });
    expect(plan.days.map((d) => d.isAfterOffer)).toEqual([false, false, true]);
    expect(plan.afterOffer).toBe(100);
  });

  it('counts a day whose messages go after the countdown ends', () => {
    // Each day goes at 10:00; the countdown ends on the second day.
    const until = (at: string) =>
      planDays({ ...base, offerEnd: { on: null, at: new Date(at) } });
    expect(until('2026-12-25T09:59:00Z').afterOffer).toBe(350);
    expect(until('2026-12-25T10:01:00Z').afterOffer).toBe(100);
    expect(until('2026-12-24T10:00:00Z').afterOffer).toBe(600);
  });

  it('has no days for nobody', () => {
    expect(planDays({ ...base, people: 0 })).toMatchObject({
      days: [],
      endsOn: null,
      afterOffer: 0,
    });
  });
});

describe('planDays with follow-ups', () => {
  const none = { on: null, at: null };
  const plan = (over: Partial<DayPlanInput>) =>
    planDays({ ...base, ...over }).days.map((d) => [d.people, d.followUps]);

  it('shows the worst case of the design: 1,086 people, then 1,086 again', () => {
    // Fri 25 and Fri 1 a repeat takes 118.
    const p = planDays({
      ...base,
      people: 1086,
      others: { '2026-12-25': 118, '2027-01-01': 118 },
      followUps: [{ gapDays: 3, offerEnd: none }],
    });
    expect(p.days.map((d) => d.people)).toEqual([
      250, 132, 250, 250, 250, 250, 250, 250, 132, 158,
    ]);
    expect(p.endsOn).toBe('2027-01-02');
    expect(p.days.reduce((n, d) => n + d.followUps, 0)).toBe(1086);
  });

  it('new people go before follow-ups, and an empty day in between stays', () => {
    expect(
      plan({ people: 10, followUps: [{ gapDays: 2, offerEnd: none }] }),
    ).toEqual([
      [10, 0],
      [0, 0],
      [10, 10],
    ]);
    expect(
      plan({
        people: 30,
        perDay: 10,
        followUps: [{ gapDays: 1, offerEnd: none }],
      }),
    ).toEqual([
      [10, 0],
      [10, 0],
      [10, 0],
      [10, 10],
      [10, 10],
      [10, 10],
    ]);
  });

  it('counts who would get the follow-up after its own offer ends', () => {
    const p = planDays({
      ...base,
      people: 10,
      followUps: [
        { gapDays: 2, offerEnd: { on: '2026-12-25', at: null } },
        { gapDays: 1, offerEnd: none },
      ],
    });
    expect(p.afterOffer).toBe(10);
    expect(p.days.map((d) => d.isAfterOffer)).toEqual([
      false,
      false,
      true,
      false,
    ]);
  });

  it('plans what is left of a running one from the days people are due', () => {
    expect(
      plan({
        people: 5,
        followUps: [
          {
            gapDays: 3,
            offerEnd: none,
            due: { '2026-12-20': 2, '2026-12-25': 4 },
          },
        ],
      }),
    ).toEqual([
      [7, 2],
      [4, 4],
      [0, 0],
      [5, 5],
    ]);
  });
});
