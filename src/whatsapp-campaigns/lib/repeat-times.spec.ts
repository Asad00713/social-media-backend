import type { Repeat } from '../../drizzle/schema/whatsapp-campaigns.schema';
import { firstRepeatDate, isTooLate, repeatTimes } from './repeat-times';

const friday: Repeat = {
  every: 'week',
  weekday: 5,
  time: '11:00',
  until: '2027-03-26',
};
const monthly = (monthDay: number, until = '2027-12-31'): Repeat => ({
  every: 'month',
  monthDay,
  time: '11:00',
  until,
});
const dates = (r: Repeat, from: string) =>
  repeatTimes(r, from, 'UTC').map((t) => t.date);

describe('repeat times', () => {
  it('counts every Friday to the last day, that day included', () => {
    const times = repeatTimes(friday, '2026-12-04', 'UTC');
    expect(times).toHaveLength(17);
    expect(times[16]).toEqual({
      number: 17,
      date: '2027-03-26',
      at: new Date('2027-03-26T11:00:00Z'),
    });
  });

  it('every 2 weeks keeps counting from the first one', () => {
    const r: Repeat = { ...friday, every: 'two_weeks', until: '2027-01-15' };
    expect(dates(r, '2026-12-04')).toEqual([
      '2026-12-04',
      '2026-12-18',
      '2027-01-01',
      '2027-01-15',
    ]);
  });

  it('the 31st is the last day of a shorter month, and the 31st again after', () => {
    expect(dates(monthly(31, '2027-04-30'), '2026-12-31')).toEqual([
      '2026-12-31',
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
      '2027-04-30',
    ]);
    // Starting in a short month doesn't make it the 28th for good.
    expect(dates(monthly(31, '2027-03-31'), '2027-02-28')).toEqual([
      '2027-02-28',
      '2027-03-31',
    ]);
  });

  it('starts today only while the hour is ahead, on the clock of the zone', () => {
    const first = (at: string, zone = 'UTC') =>
      firstRepeatDate(friday, new Date(at), zone);
    expect(first('2026-12-25T10:59:00Z')).toBe('2026-12-25');
    expect(first('2026-12-25T11:00:00Z')).toBe('2027-01-01');
    expect(first('2026-12-26T09:00:00Z')).toBe('2027-01-01');
    // 07:00 UTC is noon in Karachi: this Friday's 11:00 is over there.
    expect(first('2026-12-25T07:00:00Z', 'Asia/Karachi')).toBe('2027-01-01');
    const month = (at: string, day: number) =>
      firstRepeatDate(monthly(day), new Date(at), 'UTC');
    expect(month('2026-12-25T09:00:00Z', 31)).toBe('2026-12-31');
    expect(month('2026-12-25T09:00:00Z', 5)).toBe('2027-01-05');
    expect(month('2027-01-31T12:00:00Z', 31)).toBe('2027-02-28');
  });

  it('keeps its hour when the clocks change', () => {
    const r: Repeat = { ...friday, until: '2027-04-02' };
    const at = repeatTimes(r, '2027-03-26', 'Europe/Berlin').map((t) =>
      t.at.toISOString(),
    );
    expect(at).toEqual([
      '2027-03-26T10:00:00.000Z',
      '2027-04-02T09:00:00.000Z',
    ]);
  });

  it('a time held up goes the same day, or just after midnight, not later', () => {
    const at = (h: string) => new Date(`2026-12-${h}:00Z`);
    expect(isTooLate(at('25T11:00'), at('25T23:00'), 'UTC')).toBe(false);
    expect(isTooLate(at('25T11:00'), at('26T00:10'), 'UTC')).toBe(true);
    expect(isTooLate(at('25T23:00'), at('26T01:00'), 'UTC')).toBe(false);
    expect(isTooLate(at('25T23:00'), at('26T03:00'), 'UTC')).toBe(true);
  });
});
