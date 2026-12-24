import type { CampaignScheduleJson } from '../../drizzle/schema/campaigns.schema';
import { postingDates } from './campaign-sync';

type BulkSchedule = Extract<CampaignScheduleJson, { type: 'bulk' }>;

const DAY_MS = 86_400_000;

/** Every date from `from` to `to`, both included. */
export function datesBetween(from: string, to: string): string[] {
  const dates: string[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let at = Date.parse(`${from}T00:00:00Z`); at <= end; at += DAY_MS) {
    dates.push(new Date(at).toISOString().slice(0, 10));
  }
  return dates;
}

/** A blackout list holds only dates the campaign's own window reaches. */
function withinWindow(schedule: BulkSchedule): BulkSchedule {
  const { startDate, endDate, blackoutDates } = schedule;
  return {
    ...schedule,
    blackoutDates: [...new Set(blackoutDates ?? [])]
      .filter((d) => d >= startDate && d <= endDate)
      .sort(),
  };
}

/**
 * The schedule with `date` as a posting day. A date past either end moves that
 * end; the days in between stay off, since nobody asked for them. Null when
 * the date is a weekend the campaign skips.
 */
export function withPostingDay(
  schedule: BulkSchedule,
  date: string,
): BulkSchedule | null {
  const startDate = date < schedule.startDate ? date : schedule.startDate;
  const endDate = date > schedule.endDate ? date : schedule.endDate;
  const gap = [
    ...datesBetween(startDate, schedule.startDate).slice(0, -1),
    ...datesBetween(schedule.endDate, endDate).slice(1),
  ];
  const next = withinWindow({
    ...schedule,
    startDate,
    endDate,
    blackoutDates: [...(schedule.blackoutDates ?? []), ...gap].filter(
      (d) => d !== date,
    ),
  });
  return postingDates(next).includes(date) ? next : null;
}

/**
 * The schedule without `date`. Taking the first or last posting day off pulls
 * that end in, so the campaign's dates stay the days it posts on. Null when no
 * posting day would be left.
 */
export function withoutPostingDay(
  schedule: BulkSchedule,
  date: string,
): BulkSchedule | null {
  const next = {
    ...schedule,
    blackoutDates: [...(schedule.blackoutDates ?? []), date],
  };
  const left = postingDates(next);
  if (left.length === 0) return null;
  return withinWindow({
    ...next,
    startDate: left[0],
    endDate: left[left.length - 1],
  });
}
