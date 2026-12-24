import { postingDates } from './campaign-sync';
import { withoutPostingDay, withPostingDay } from './schedule-window';

// Thursday to Monday.
const schedule = {
  type: 'bulk' as const,
  startDate: '2026-10-01',
  endDate: '2026-10-05',
  defaultTime: '09:00',
  timezone: 'Asia/Karachi',
  blackoutDates: [] as string[],
  skipWeekends: false,
};

describe('withPostingDay', () => {
  it('moves the end to a later day', () => {
    const next = withPostingDay(schedule, '2026-10-06');
    expect(next).toMatchObject({ endDate: '2026-10-06', blackoutDates: [] });
  });

  it('keeps the days between the old end and the new day off', () => {
    const next = withPostingDay(schedule, '2026-10-08')!;
    expect(next.endDate).toBe('2026-10-08');
    expect(postingDates(next).slice(-2)).toEqual(['2026-10-05', '2026-10-08']);
  });

  it('moves the start to an earlier day', () => {
    const next = withPostingDay(schedule, '2026-09-28')!;
    expect(postingDates(next).slice(0, 2)).toEqual([
      '2026-09-28',
      '2026-10-01',
    ]);
  });

  it('puts a removed day back', () => {
    const next = withPostingDay(
      { ...schedule, blackoutDates: ['2026-10-02'] },
      '2026-10-02',
    );
    expect(next?.blackoutDates).toEqual([]);
  });

  it('refuses a weekend the campaign skips', () => {
    expect(
      withPostingDay({ ...schedule, skipWeekends: true }, '2026-10-10'),
    ).toBeNull();
  });
});

describe('withoutPostingDay', () => {
  it('blacks out a day in the middle', () => {
    expect(withoutPostingDay(schedule, '2026-10-02')).toMatchObject({
      startDate: '2026-10-01',
      endDate: '2026-10-05',
      blackoutDates: ['2026-10-02'],
    });
  });

  it('pulls the end in to the last day that still posts', () => {
    // Monday goes, and the weekend before it was already off.
    expect(
      withoutPostingDay({ ...schedule, skipWeekends: true }, '2026-10-05'),
    ).toMatchObject({ endDate: '2026-10-02', blackoutDates: [] });
  });

  it('refuses to take the only day', () => {
    expect(
      withoutPostingDay({ ...schedule, endDate: '2026-10-01' }, '2026-10-01'),
    ).toBeNull();
  });
});
