// When a repeating campaign goes. Hand-written: four rules on a wall clock,
// where a calendar library would skip the 31st in a short month.

import {
  addDays,
  localDateOf,
  wallClockToUtc,
  zonedClock,
} from '../../planner/lib/workspace-time';
import type { Repeat } from '../../drizzle/schema/whatsapp-campaigns.schema';

/** An end is always asked for, and never more than a year away. */
export const REPEAT_MAX_DAYS = 366;
/** A year of weeks and one more: no list of times is longer. */
const MAX_TIMES = 54;
/** A time that was held up still goes this long after midnight. */
const LATE_MS = 3 * 3_600_000;

export interface RepeatTime {
  /** 1 for the first; stays the same when others are skipped. */
  number: number;
  /** yyyy-MM-dd in the workspace's zone. */
  date: string;
  at: Date;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The day in that month, or the month's last one. */
function dayOfMonth(year: number, month: number, day: number): string {
  const last = new Date(Date.UTC(year, month + 1, 0));
  const y = last.getUTCFullYear();
  const m = last.getUTCMonth() + 1;
  return `${y}-${pad(m)}-${pad(Math.min(day, last.getUTCDate()))}`;
}

/** The first day it can go: today only while its hour is still ahead. */
export function firstRepeatDate(r: Repeat, now: Date, timeZone: string) {
  const today = zonedClock(now, timeZone);
  const isAhead = (date: string) =>
    wallClockToUtc(date, r.time, timeZone) > now;
  if (r.every === 'month') {
    const [y, m] = today.date.split('-').map(Number);
    const date = dayOfMonth(y, m - 1, r.monthDay);
    return isAhead(date) ? date : dayOfMonth(y, m, r.monthDay);
  }
  const date = addDays(today.date, (r.weekday - today.weekday + 7) % 7);
  return isAhead(date) ? date : addDays(date, 7);
}

/** Every time from `from` (the first one's day) to the end. */
export function repeatTimes(
  r: Repeat,
  from: string,
  timeZone: string,
): RepeatTime[] {
  const [y, m] = from.split('-').map(Number);
  const times: RepeatTime[] = [];
  for (let i = 0; i < MAX_TIMES; i += 1) {
    const date =
      r.every === 'month'
        ? dayOfMonth(y, m - 1 + i, r.monthDay)
        : addDays(from, i * (r.every === 'week' ? 7 : 14));
    if (date > r.until) break;
    times.push({
      number: i + 1,
      date,
      at: wallClockToUtc(date, r.time, timeZone),
    });
  }
  return times;
}

/** The first time a repeat would go when it is launched now; null = none left. */
export function firstRepeatTime(
  r: Repeat | null,
  now: Date,
  timeZone: string,
): RepeatTime | null {
  if (!r) return null;
  const from = firstRepeatDate(r, now, timeZone);
  return repeatTimes(r, from, timeZone)[0] ?? null;
}

/** Friday's special is not sent on Saturday. */
export const isTooLate = (
  plannedAt: Date,
  now: Date,
  timeZone: string,
): boolean =>
  localDateOf(now, timeZone) > localDateOf(plannedAt, timeZone) &&
  now.getTime() > plannedAt.getTime() + LATE_MS;
