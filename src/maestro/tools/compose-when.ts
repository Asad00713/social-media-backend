// Hand-rolled on purpose: reading a time the model passed in the workspace's
// own clock is this product's contract with the model (see the tool
// descriptions), and the zone maths reuses the app's own helpers.

import {
  addDays,
  localDateOf,
  safeTimeZone,
  wallClockToUtc,
  zonedClock,
} from '../../planner/lib/workspace-time';

/** A wall-clock time with no zone: "2026-12-15T17:00" (seconds optional). */
const WALL_CLOCK = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/;

/** A named day and a 24-hour time: "tuesday 17:00", "tomorrow 9:30". */
const NAMED_DAY =
  /^(today|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+(\d{1,2}):(\d{2})$/i;

/** A full ISO date-time WITH a zone. Never Date's lenient free-text parsing. */
const ZONED_ISO =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

const WEEKDAYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function validClock(hour: number, minute: number): boolean {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

/**
 * "Tuesday 17:00", resolved in the workspace's calendar: the soonest such
 * day still ahead (today if that time has not passed, else next week).
 * "today" never rolls over: a time already gone is refused as past.
 */
function namedDayTime(
  m: RegExpExecArray,
  timeZone: string,
  now: Date,
): Date | null {
  const day = m[1].toLowerCase();
  const hour = Number(m[2]);
  const minute = Number(m[3]);
  if (!validClock(hour, minute)) return null;
  const time = `${pad(hour)}:${pad(minute)}`;
  const today = localDateOf(now, timeZone);
  if (day === 'today') return wallClockToUtc(today, time, timeZone);
  if (day === 'tomorrow') {
    return wallClockToUtc(addDays(today, 1), time, timeZone);
  }
  const ahead =
    (WEEKDAYS.indexOf(day) - zonedClock(now, timeZone).weekday + 7) % 7;
  const first = wallClockToUtc(addDays(today, ahead), time, timeZone);
  return first.getTime() > now.getTime()
    ? first
    : wallClockToUtc(addDays(today, ahead + 7), time, timeZone);
}

/**
 * Read a time the model passed. A bare wall-clock time is the user's own
 * clock, resolved in the workspace zone — the model is told not to do zone
 * arithmetic. Anything carrying a zone is the instant it names. Null for
 * anything unreadable: never a guess.
 */
export function parseWhen(
  value: string,
  timeZone: string,
  now: Date = new Date(),
): Date | null {
  const raw = value.trim();
  const tz = safeTimeZone(timeZone);
  const wall = WALL_CLOCK.exec(raw);
  if (wall) {
    const hour = Number(wall[2]);
    const minute = Number(wall[3]);
    if (!validClock(hour, minute)) return null;
    return wallClockToUtc(wall[1], `${wall[2]}:${wall[3]}`, tz);
  }
  const named = NAMED_DAY.exec(raw);
  if (named) return namedDayTime(named, tz, now);
  if (!ZONED_ISO.test(raw)) return null;
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** The label the Planner shows for a time — "Tue, Sep 1, 2:00 PM". */
export function localLabel(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: safeTimeZone(timeZone),
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(iso));
}

/** What the model is told to pass, quoted in every "couldn't read" refusal. */
export const WHEN_FORMAT_HINT =
  'Pass "<day> HH:mm" (day = today, tomorrow or a weekday) or "YYYY-MM-DDTHH:mm", 24-hour, in the user\'s own clock.';
