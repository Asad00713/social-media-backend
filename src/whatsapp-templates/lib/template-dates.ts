// How the WhatsApp templates feature writes a date for people (spec §5.4):
// "Dec 12", "4:20 PM", "Dec 12, 4:14 PM", "Today, 1:20 PM", "2 min ago".
// Always in the workspace time zone; an unknown zone falls back to UTC.

import {
  formatDay,
  formatMonthDay,
  formatTime,
  usableZone,
} from '../../email/links/format-when';

export type TemplateDateStyle = 'date' | 'time' | 'datetime' | 'relative';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Same calendar day in `timeZone` (the year included). */
function isSameLocalDay(a: Date, b: Date, timeZone: string): boolean {
  return formatDay(a, timeZone) === formatDay(b, timeZone);
}

function dayLabel(date: Date, timeZone: string, now: Date): string {
  return isSameLocalDay(date, now, timeZone)
    ? 'Today'
    : formatMonthDay(date, timeZone);
}

/**
 * `date` "Dec 12" ("Today" on the same local day), `time` "4:20 PM",
 * `datetime` "Dec 12, 4:14 PM" ("Today, 1:20 PM"), `relative` "{n} min ago"
 * under an hour (at least 1), "{n} h ago" under a day, else the `date` style.
 */
export function formatTemplateDate(
  date: Date,
  timeZone: string,
  style: TemplateDateStyle,
  now: Date,
): string {
  const zone = usableZone(timeZone);
  switch (style) {
    case 'date':
      return dayLabel(date, zone, now);
    case 'time':
      return formatTime(date, zone);
    case 'datetime':
      return `${dayLabel(date, zone, now)}, ${formatTime(date, zone)}`;
    case 'relative': {
      // A date a little ahead of `now` (clock skew) reads as just now.
      const ago = Math.max(0, now.getTime() - date.getTime());
      if (ago < HOUR_MS) {
        return `${Math.max(1, Math.floor(ago / MINUTE_MS))} min ago`;
      }
      if (ago < DAY_MS) return `${Math.floor(ago / HOUR_MS)} h ago`;
      return dayLabel(date, zone, now);
    }
  }
}
