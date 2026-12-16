import { formatTemplateDate } from './template-dates';

const TZ = 'America/New_York';
// 12:00 PM in New York.
const NOW = new Date('2026-12-15T17:00:00Z');
const at = (s: string) => new Date(s);

describe('formatTemplateDate', () => {
  it('formats the four styles', () => {
    expect(
      formatTemplateDate(at('2026-12-02T15:00:00Z'), TZ, 'date', NOW),
    ).toBe('Dec 2');
    expect(
      formatTemplateDate(at('2026-12-15T15:00:00Z'), TZ, 'date', NOW),
    ).toBe('Today');
    expect(
      formatTemplateDate(at('2026-12-15T21:20:00Z'), TZ, 'time', NOW),
    ).toBe('4:20 PM');
    expect(
      formatTemplateDate(at('2026-12-12T21:14:00Z'), TZ, 'datetime', NOW),
    ).toBe('Dec 12, 4:14 PM');
    expect(
      formatTemplateDate(at('2026-12-15T18:20:00Z'), TZ, 'datetime', NOW),
    ).toBe('Today, 1:20 PM');
    expect(
      formatTemplateDate(at('2026-12-15T16:58:00Z'), TZ, 'relative', NOW),
    ).toBe('2 min ago');
    expect(
      formatTemplateDate(at('2026-12-15T14:00:00Z'), TZ, 'relative', NOW),
    ).toBe('3 h ago');
    expect(
      formatTemplateDate(at('2026-12-02T15:00:00Z'), TZ, 'relative', NOW),
    ).toBe('Dec 2');
  });

  it('"Today" is the local day of the time zone, not the UTC day', () => {
    // 11:59 PM on Dec 14 in New York, already Dec 15 in UTC.
    expect(
      formatTemplateDate(at('2026-12-15T04:59:00Z'), TZ, 'date', NOW),
    ).toBe('Dec 14');
    // 12:01 AM on Dec 15 in New York.
    expect(
      formatTemplateDate(at('2026-12-15T05:01:00Z'), TZ, 'date', NOW),
    ).toBe('Today');
  });

  it('relative: never "0 min ago", and a moment ahead of now reads as 1 min', () => {
    expect(
      formatTemplateDate(at('2026-12-15T16:59:40Z'), TZ, 'relative', NOW),
    ).toBe('1 min ago');
    expect(
      formatTemplateDate(at('2026-12-15T17:00:05Z'), TZ, 'relative', NOW),
    ).toBe('1 min ago');
    // 23 h 59 min is still hours; a day or more falls back to the date.
    expect(
      formatTemplateDate(at('2026-12-14T17:01:00Z'), TZ, 'relative', NOW),
    ).toBe('23 h ago');
    expect(
      formatTemplateDate(at('2026-12-14T17:00:00Z'), TZ, 'relative', NOW),
    ).toBe('Dec 14');
  });

  it('an unknown time zone falls back to UTC instead of throwing', () => {
    expect(
      formatTemplateDate(
        at('2026-12-12T21:14:00Z'),
        'Mars/Olympus',
        'datetime',
        NOW,
      ),
    ).toBe('Dec 12, 9:14 PM');
  });
});
