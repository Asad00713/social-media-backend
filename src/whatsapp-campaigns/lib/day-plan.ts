// How a campaign is spread over days. Meta lets a business reach a number of
// new people in a moving 24 hours, shared by all its campaigns, so each day
// goes out at the same time as the first. An estimate for the screen: the
// sender counts the real 24 hours again before every batch.

import {
  addDays,
  wallClockToUtc,
  zonedClock,
} from '../../planner/lib/workspace-time';
import type { QuietHours } from '../../drizzle/schema/whatsapp-campaigns.schema';

/** A nicer hour than the first one after the quiet hours. */
const MORNING = '10:00';
/** Never reached by a real list (10,000 people at 50 a day is 200 days). */
const MAX_DAYS = 1000;

/** An offer can end with a day, at a moment, or both. */
export interface OfferEnd {
  /** The last day it holds (yyyy-MM-dd). */
  on: string | null;
  at: Date | null;
}

export interface DayPlanInput {
  people: number;
  /** Meta's limit for the business; null = unlimited. */
  perDay: number | null;
  startAt: Date;
  timeZone: string;
  quietHours: QuietHours;
  /** People other campaigns already have planned, by day (yyyy-MM-dd). */
  others: Record<string, number>;
  /** Already messaged in the 24 hours before the start. */
  usedBefore: number;
  offerEnd: OfferEnd;
  /**
   * The messages after the first. The plan is the worst case: nobody replies.
   * New people come first on a full day, so everyone hears it once before
   * anyone hears it twice.
   */
  followUps?: PlannedFollowUp[];
}

export interface PlannedFollowUp {
  gapDays: number;
  offerEnd: OfferEnd;
  /** While it runs: people who can still get it, by the day it is their turn. */
  due?: Record<string, number>;
}

export interface PlannedDay {
  date: string;
  /** All messages of the day, follow-ups included. */
  people: number;
  /** Of those, how many are follow-ups. */
  followUps: number;
  others: number;
  isAfterOffer: boolean;
}

export interface DayPlan {
  /** When the first message goes: later than asked in quiet hours. */
  startsAt: string;
  isMovedByQuietHours: boolean;
  /** From the start to the last message; a full day has `people: 0`. */
  days: PlannedDay[];
  endsOn: string | null;
  /** People who would get the offer after it ends. */
  afterOffer: number;
}

/** A zone's wall clock as HH:mm. */
export const hhmm = (c: { hour: number; minute: number }) =>
  `${String(c.hour).padStart(2, '0')}:${String(c.minute).padStart(2, '0')}`;

export function isQuiet(time: string, q: QuietHours): boolean {
  if (!q.enabled || q.from === q.to) return false;
  return q.from < q.to
    ? time >= q.from && time < q.to
    : time >= q.from || time < q.to;
}

/** `startAt`, or the next open morning when it falls in quiet hours. */
export function openStart(
  startAt: Date,
  timeZone: string,
  q: QuietHours,
): Date {
  const clock = zonedClock(startAt, timeZone);
  const time = hhmm(clock);
  if (!isQuiet(time, q)) return startAt;
  const isBeforeMidnight = q.from > q.to && time >= q.from;
  const date = isBeforeMidnight ? addDays(clock.date, 1) : clock.date;
  const open = q.to <= MORNING && !isQuiet(MORNING, q) ? MORNING : q.to;
  return wallClockToUtc(date, open, timeZone);
}

export function planDays(input: DayPlanInput): DayPlan {
  const { perDay, timeZone, others } = input;
  const start = openStart(input.startAt, timeZone, input.quietHours);
  const clock = zonedClock(start, timeZone);
  const goesAt = (date: string, i: number) =>
    i === 0 ? start : wallClockToUtc(date, hhmm(clock), timeZone);
  const isOver = (end: OfferEnd, date: string, i: number): boolean =>
    (end.on !== null && date > end.on) ||
    (end.at !== null && goesAt(date, i) >= end.at);

  const followUps = input.followUps ?? [];
  const messages = [
    {
      gapDays: 0,
      offerEnd: input.offerEnd,
      due: { [clock.date]: input.people },
    },
    ...followUps.map((f) => ({ ...f, due: { ...f.due } })),
  ];
  // Who is past their day counts for the first one.
  for (const m of messages) {
    for (const [date, n] of Object.entries(m.due)) {
      if (date >= clock.date) continue;
      delete m.due[date];
      m.due[clock.date] = (m.due[clock.date] ?? 0) + n;
    }
  }
  const waiting = messages.map(() => 0);
  let left = messages.reduce(
    // Each person of a message can still get all the ones after it.
    (sum, m, k) =>
      sum +
      Object.values(m.due).reduce((a, b) => a + b, 0) * (messages.length - k),
    0,
  );

  const days: PlannedDay[] = [];
  let afterOffer = 0;
  for (let i = 0; left > 0 && i < MAX_DAYS; i += 1) {
    const date = addDays(clock.date, i);
    const taken = others[date] ?? 0;
    let room =
      perDay === null
        ? Infinity
        : Math.max(0, perDay - taken - (i === 0 ? input.usedBefore : 0));
    const day: PlannedDay = {
      date,
      people: 0,
      followUps: 0,
      others: taken,
      isAfterOffer: false,
    };
    messages.forEach((m, k) => {
      waiting[k] += m.due[date] ?? 0;
      const people = Math.min(waiting[k], room);
      if (people === 0) return;
      waiting[k] -= people;
      room -= people;
      left -= people;
      day.people += people;
      if (k > 0) day.followUps += people;
      if (isOver(m.offerEnd, date, i)) {
        day.isAfterOffer = true;
        afterOffer += people;
      }
      const next = messages[k + 1];
      if (!next) return;
      const on = addDays(date, next.gapDays);
      next.due[on] = (next.due[on] ?? 0) + people;
    });
    days.push(day);
  }

  return {
    startsAt: start.toISOString(),
    isMovedByQuietHours: start.getTime() !== input.startAt.getTime(),
    days,
    endsOn: days[days.length - 1]?.date ?? null,
    afterOffer,
  };
}
